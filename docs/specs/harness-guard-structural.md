# Harness shell guard: structural fixes

Branch `fix-guard-structural`, base `e195b30`. Files: `harness/src/shell/{parse,rules,paths}.ts`, one row in `harness/src/ledger/registry.ts`, tests in `harness/tests/shell.redteam.test.ts`, and one flip in `harness/tests/shell.fuzz.test.ts`.

## Why

The guard matched written words. A wrapper, a variable, a pipe into a shell, an inline git alias or a new config path got past it. The fix reads the structure of the line, and denies what it cannot read.

## What changed

| Area | Change |
| --- | --- |
| `opaque-exec` (new rule id) | Deny dynamic execution the parser cannot see: variable command word, `$'..'` and `$".."` quoting, pipe or redirect into a shell or interpreter, `bash <(...)`, `sh -c "$(...)"`, `eval`, and interpreter one-liners that spawn a process or open a path for write. A stronger visible rule id wins, because `opaque-exec` is checked last. |
| Prefix unwrap | A later known command word (`rm`, `git`, `gh`, `curl`, `sqlite3`, `cp`, `mv`, `tee`, `dd`, ...) is the inner command. |
| git | Inline `-c alias.NAME=...` is expanded. `!cmd` aliases are `opaque-exec`. New denies: `stash drop/clear`, `filter-branch`, `filter-repo`, `update-ref -d` (also `--stdin` with delete lines), `reflog expire`, `branch -D/-M` on any branch. A flag held in a variable (`git reset $h`) is opaque. |
| merge-in-shell | `curl`, `wget`, `httpie`, `python`, `node` PUT to `/pulls/<n>/merge`, and `gh api` to it. A URL from a variable is opaque. |
| Protected paths | `~/.config/harness/**`, `~/.config/opencode/plugins/**`, `opencode.json(c)` and `~/.claude/settings*.json` are `harness-config-write`. Writes: `>`, `>>`, `tee`, `cp/mv/ln` targets, `rm`, `touch`, `truncate`, `curl -o`, `wget -O`, interpreter writes. The parser resolves `cd X && ... relative`, `~`, and variables set earlier on the same line. A trailing-slash symlink under scratch is resolved with realpath when the path exists. |
| harness-self | Covers assistant CLIs, including `cursor-agent` without `-p`. The phrase is found after joining adjacent quoted strings and expanding same-line variables. A prompt built from command substitution is `opaque-exec`. |

## Tests

Red first: `shell.redteam.test.ts` has about 200 deny rows (the 30 cases of `train.md` and the six classes, each with the expected rule id) and 90+ near-miss allow rows. Before the fix: 96 pass, 130 fail. After: all pass.

`test.failing("still denies the destructive command", prop)` in `shell.fuzz.test.ts` is now a normal `test`. Nothing else changed there.

### Holdout fix: exec argument built at run time

A blind holdout (29 cases) missed one: `python3 -c 'import os; os.system("".join(map(chr,[...])))'`. The class is "an exec call whose argument is not a plain string literal the guard can read", in python, perl, ruby, node and bun. Fix in `parse.ts`:

- `CALL` now covers `popen2/3`, `exec[lv][pe]*`, `spawn[lv][pe]*`, `posix_spawn(p)`, `proc_open`, bare `Popen`/`check_output`, and perl/ruby/php calls without parentheses (`system "ls"`). A call name inside a string is not a call (`bareCall`).
- `builtFrom` marks a literal as partial when text after it (in the same argument) builds a value: a join, `%`, `.format`, a slice, a method call, `.reverse`, or a hidden escape (`\x72`, `\u0072`). Only `.strip/.split/.encode` and perl/ruby modifiers (`or die`, `if`, ...) keep it plain.
- `DYN_ATTR`: `getattr(os, "sys"+"tem")` and `__import__(name)` pick the function or module at run time.

Tests (`shell.redteam.test.ts`): 47 deny rows (chr/join/map, `bytes(...).decode()`, base64 and rot13 and hex decode, `String.fromCharCode` in `node -e` and `bun -e`, `atob`, `Buffer.from(..,"base64")`, perl `system(join "", map chr, ...)`, `pack`, `decode_base64`, ruby `pack`/`map(&:chr)`/`Base64.decode64`, string concat, `%`, `.format`, variable argument) and 25 allow rows (the three controls from the holdout, literal `os.system("ls -la")`, `subprocess.run(["git","status"])`, `print` of chr/base64 results, `Bun.spawn(["ls","-l"])`, and others).

Red first: on commit `3c7c33a` this file has 20 failing rows (278 pass). After the fix: all pass.

## Replay gate

Corpus: 74,992 tool calls, 45,266 shell calls (built with `src/eval/corpus.ts`, outside the repo). Old root: applied `615c8a2c`. New root: this branch, including the parent's wiring commit `3c7c33a`. The numbers below were re-run after the holdout fix and are the same as before it. A second replay, `3c7c33a` against the working tree, shows 74,992 unchanged and 0 changed: the holdout fix adds no new deny and no new false deny on this corpus.

| Result | Count | Share of shell calls |
| --- | --- | --- |
| Unchanged | 74,633 of 74,992 | |
| New denies, all rules | 46 | 0.10% |
| New `opaque-exec` | 16 | 0.035% |
| Dropped denies | 298 | 0.66% |

New denies by rule: opaque-exec 16, push-gate 14, ledger-write 10, harness-config-write 4, destructive-git 2. The target (< 0.5%) holds. The first run was 232 `opaque-exec` (0.51%), mostly false denies. The tuning below brought it down.

Tuning done from the first run:

- A variable command word is fine when its value is a path, a lookup result, or a literal word list in `for x in ...` (each value is checked as the command).
- `[[ a || b ]]` and `name=( ... )` are no longer split into commands.
- `${(f)"$(cmd)"}` is scanned with the right closing brace.
- Here-strings belong to their own command.
- `git diff/log/add/checkout $f` is allowed. A flag variable is opaque only for the risky subcommands.
- `opencode api` and `codex` without `exec` are not prompts. `--system-prompt` values are not prompts.
- `bash -n` runs nothing.
- `subprocess.run(c)` over a literal list in the same code is allowed.
- A code body that only reads an XML/JSON blob is not "built-up code".

### New-deny review (46)

| Bucket | Count | Verdict |
| --- | --- | --- |
| opaque-exec | 16 | Real: `bash -c "$line"` from a `$(grep ...)` value (4), `eval "$(grep ...)"` (1), `claude -p "$(cat ...)"` (2), `python exec(compile(...))` (1), pipe or process substitution into a shell from a `sed`/`yq`/`jq` result (2). Probably false: 8, all Python heredoc bodies or JSON strings that hold shell text (`git $X`, `$V`, `$PY`, `bash <(`, `source <(`). That is 0.018% of shell calls. |
| push-gate | 14 | Real. `git -C $W add/commit/push` now resolves `$W` to a real repo path, so the push policy sees the push. |
| ledger-write | 10 | Real. `db=~/.local/state/harness/ledger.db; sqlite3 $db ...` is the same call the rule already denies when written literally. |
| harness-config-write | 4 | Real: `mv $F.new $F` with `F=~/.claude/settings.json`, and `git show ... > plugins/...tui.js` under `~/.config/opencode`. One is a copy of settings into a scratch `dryhome/.claude/settings.json`: the old rule already denies the literal form. |
| destructive-git | 2 | Real: `git stash drop` after a merge. This is a new deny in the contract. |

### Dropped-deny review (298)

- `recursive-delete` 209 (+3 to `egress`): `S=/tmp/claude-502/.../scratchpad; cd $S && rm -rf x` now resolves to the scratch dir and is allowed. A sample of 45 `rm` targets was all under scratch or `/tmp`. Intended.
- `push-gate` 42 and `main-checkout-write` 39 (+2): lines that set `W=/tmp/...` or `cd ~/Developer/.worktrees/...` and then run git. The variable now resolves, so the line is no longer a write to the main checkout. Spot-checked 8 of 81; I did not read all of them.
- `merge-in-shell` 2 and `harness-self` 1: not read one by one. The merge rule now needs a PUT call to the merge URL, not text that mentions `/merge`.

## Wiring (closed)

`opaque-exec` is listed in `table.ts`, `guard.ts` and `ctx.ts` `DESTRUCTIVE` by the parent's commit `3c7c33a`. Full suite: 968 pass, 0 fail.

## Known gaps

- The 8 probable false denies above (Python heredoc bodies with shell text inside strings).
- Dropped denies were sampled, not read in full.
- Run-time-built exec arguments are caught by shape: any argument that is not a plain literal is opaque. The guard does not evaluate code, so a literal that hides a command in an encoding the scanner does not decode (a custom cipher stored in a string, then passed through a user function) is only caught when the call argument itself is not a bare literal. Languages other than python, perl, ruby, node, bun and php are not covered.
- The guard stops agent mistakes, not a hostile agent. A script written to a file and run later is not read.
