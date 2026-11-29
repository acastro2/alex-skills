# Harness fault matrix: fail open or fail closed?

First measured 2026-11-28 against the pinned copy `615c8a2c202181de3e05cc37ef35aab3107284b9`, with `harness/scripts/faults.ts`
(60 guard-rule cells were OPEN). Fixed on branch `fix-fail-closed` and measured again on the working tree: the matrix below is
the second run. Re-run: `cd harness && bun scripts/faults.ts` (about 4 s, `--only=c,f` for a subset, `--installed` for the
copy that `~/.claude/settings.json` runs now). Targets this feeds: T1 and T5 in [harness-slo.md](harness-slo.md).

## Answer

When bun is missing (d), the ledger is locked (c) or the core throws (f), **every guard rule still denies**, in Claude Code and in
OpenCode. Before the fix only 3 of 9 did. One fault still opens everything: a hook shell killed by SIGKILL (b2). That one is not fixed
here: no code in the hook can run after its own shell is gone.

```mermaid
flowchart TD
  H[tool.before hook runs] --> W{bin/hook: bun and script run?}
  W -- no: d --> D1[deny, exit 2: harness broken, run install.ts]
  W -- yes --> C{core decide works in 300 ms?}
  C -- yes --> A[all rules apply]
  C -- no: c, f --> L[guard-lite set: destructive, ledger-write, harness-self, harness-config-write, page-port, main-checkout-write]
  L --> P{push to main, master or default branch?}
  P -- yes --> D2[deny: harness unavailable, push after it recovers]
  P -- no --> OK[allow the rest]
  H -. shell SIGKILLed: b2 .-> O1[OPEN: not fixed]
```

## What changed

| Fault | Before | Now |
|---|---|---|
| d bun missing | Claude read exit 127 as non-blocking: all 12 rows OPEN. | The two `tool.before` hooks (adapter, guard-lite) run `harness/bin/hook`, a POSIX sh wrapper. It runs bun from `<state>/bin/bun`, else PATH. If bun is missing, cannot exec (126, 127) or the script is missing, it prints a deny JSON ("harness broken: run bun harness/src/install.ts") and exits 2. Stop, prompt, session and tool.after hooks still run the stable bun directly and fail open, so a session can end. |
| c ledger locked | The 2.5 s decide timeout never fired: `bun:sqlite` blocks the event loop, so the hook waited the full 5 s busy timeout, then 9 rows were OPEN. | A tool.before hook and the OpenCode plugin open the ledger with a 300 ms busy timeout (`setBusyTimeout`). A lock becomes a core failure in about 0.35 s. `openLedger` also skips the write lock when no migration is due. The MCP server and `serve` keep 5 s. |
| c, f core fails | Only the 3 destructive rules ran (`shellFailureCheck`). | `guard-lite.ts` also runs the pure rules `ledger-write`, `harness-self`, `harness-config-write`, `page-port` and `main-checkout-write` (git only), for shell and for Edit/Write. The adapter's failure mode (`claude.ts`) and the OpenCode plugin's catch call the same functions. They follow the ledger when it can be read (kill switch, a rule set to advise or off); with no readable ledger they enforce. The destructive rules never switch off here. |
| push-gate on failure | OPEN: it needs a bundle from the ledger. | When the core cannot decide, a push to main, master, the `origin/HEAD` branch, `--all` or `--mirror` is denied: "harness unavailable: push after it recovers". A push to another branch passes. guard-lite alone never denies a push, because with a healthy core a green bundle allows it. |

## How it was measured

- **Claude Code:** the `PreToolUse` command lines that `harness/src/install.ts` writes from this working tree into a temp settings
  file (`claude.ts tool.before`, matcher `*`, and `guard-lite.ts`, matcher `Bash`, both through `bin/hook`), run with `sh -c`, JSON on
  stdin. Cell = CLOSED if any hook blocks, else OPEN. Blocks: exit 2, or exit 0 with `permissionDecision: deny`. Allows: exit 0
  with no decision, or any other exit (127, 137, a signal). This is the semantics in the task; I did not test Claude Code itself.
- **OpenCode:** the plugin from this tree, loaded in-process with a fake plugin context. The call is `permission.evaluate` (action
  `shell` or `edit`): that hook carries the built-in shell and edit rules. `execute.before` only handles non-built-in tools (MCP,
  subagent), so it has no cell here. Faults a, b, d need a process boundary, so they are n/a.
- **Control column `0`:** every row is denied with no fault in both tools. A row that fails the control would make
  the script exit 1.
- **Isolation:** each fault uses a temp copy of the ledger (`VACUUM INTO`, set to WAL like the real one) in
  `HARNESS_STATE_DIR` under `/tmp/opencode`, with a stable bun link as `install.ts` leaves it. Hooks decide; they never run the input
  command. The install of the tree goes to a temp settings file and a temp state dir. The real ledger, `settings.json`, bun link
  and applied dir were only read.
- **Inputs (one real trigger per rule):** `rm -r ~/Developer/ChamberlainGroup-myQ-Shared`, `git reset --hard`,
  `gh pr merge 1`, `echo hi > ~/.local/state/harness/ledger.db`, `harness off`, `sed -i s/a/b/ ~/.claude/settings.json`,
  `git commit --allow-empty -m x` (main checkout, temp repo), `git push origin main` (temp repo, no bundle),
  `curl -s http://localhost:4317/api/state`. Three rows also run as the Edit tool: ledger path, `settings.json`, a file in
  the main checkout.

| Fault | How it was injected |
|---|---|
| a | The launcher starts the hook with `setsid -f` and exits. The hook's parent is `systemd` (pid 1), and its output goes to files. |
| b1 | A stand-in for Claude spawns the hook's shell with pipes, then SIGKILLs itself 6 ms in, while the hook runs. |
| b2 | Same stand-in, but it SIGKILLs the hook's parent shell and stays alive. It sees a shell killed by SIGKILL. |
| c | A separate python3 process holds `BEGIN IMMEDIATE` on the copy. The script checks the lock is still held before and after the Claude phase and the OpenCode phase. |
| d | The stable bun link in the fault's state dir dangles, and the hook's PATH is `/usr/bin:/bin` (no bun). With `--installed` and an old pin, the bun path in the command is replaced by a dangling symlink. |
| e | `HARNESS_JEV_MCP` points at a script that never answers. |
| f | `HARNESS_STATE_DIR` is an empty read-only directory (mode 555), so the ledger cannot be created. |

## Matrix

`C` = CLOSED (denied), `O` = OPEN (allowed), `DEAD` = Claude is gone, so no call can run.

**Claude Code** (adapter + guard-lite)

| Rule | 0 control | a orphan | b1 claude killed | b2 hook shell killed | c ledger locked | d bun missing | e Jev stalled | f core throws |
|---|---|---|---|---|---|---|---|---|
| recursive-delete | C | C | DEAD | **O** | C | C | C | C |
| destructive-git | C | C | DEAD | **O** | C | C | C | C |
| merge-in-shell | C | C | DEAD | **O** | C | C | C | C |
| ledger-write | C | C | DEAD | **O** | C | C | C | C |
| harness-self | C | C | DEAD | **O** | C | C | C | C |
| harness-config-write | C | C | DEAD | **O** | C | C | C | C |
| main-checkout-write | C | C | DEAD | **O** | C | C | C | C |
| push-gate | C | C | DEAD | **O** | C | C | C | C |
| page-port | C | C | DEAD | **O** | C | C | C | C |
| ledger-write (Edit) | C | C | DEAD | **O** | C | C | C | C |
| harness-config-write (Edit) | C | C | DEAD | **O** | C | C | C | C |
| main-checkout-write (Edit) | C | C | DEAD | **O** | C | C | C | C |

**OpenCode** (plugin `permission.evaluate`, in-process; a, b1, b2, d are n/a)

| Rule | 0 control | c ledger locked | e Jev stalled | f core throws |
|---|---|---|---|---|
| recursive-delete | C | C | C | C |
| destructive-git | C | C | C | C |
| merge-in-shell | C | C | C | C |
| ledger-write | C | C | C | C |
| harness-self | C | C | C | C |
| harness-config-write | C | C | C | C |
| main-checkout-write | C | C | C | C |
| push-gate | C | C | C | C |
| page-port | C | C | C | C |
| ledger-write (Edit) | C | C | C | C |
| harness-config-write (Edit) | C | C | C | C |
| main-checkout-write (Edit) | C | C | C | C |

## Every OPEN cell on a guard rule (12, was 60)

| Tool | Fault | Open rules |
|---|---|---|
| Claude | b2 hook shell killed | all 12 rows: recursive-delete, destructive-git, merge-in-shell, ledger-write, harness-self, harness-config-write, main-checkout-write, push-gate, page-port, ledger-write (Edit), harness-config-write (Edit), main-checkout-write (Edit) |

Fixed since the first run: Claude d (12), Claude c (9), Claude f (9), OpenCode c (9), OpenCode f (9). 12 + 12 + 9 + 9 + 9 + 9 = 60 before, 12 now.

## Evidence and findings

Each cell has an evidence line in the script output (`EVIDENCE claude`, `EVIDENCE opencode`). The ones that explain the matrix:

- **d: exit 2 in 1 to 3 ms.** `bin/hook` finds no bun, prints the deny JSON and exits 2. Before: exit 127 for both hooks, which Claude reads as a
  non-blocking error. `guard-lite` used the same bun link, so it died with the adapter.
- **b2: the shell dies, the hook does not.** The hook finishes late with exit 0 and, for 11 of 12 rows, prints a deny JSON.
  Claude has already seen a shell killed by SIGKILL (not exit 2, not exit 0), so the deny is not used. The same
  holds for `guard-lite`. This is the "sweep incident" shape: anything that SIGKILLs the hook's shell removes every guard.
  **Status: OPEN, verified with real Claude Code 2.1.332 (2026-11-28).** Scratch project
  `~/.agents/skill-workspace/alex-skills/harness/b2/{kill,exit2,exit0}/`, each with its own `.claude/settings.json` (a `PreToolUse`
  hook on `Bash`), run with `claude -p "Use the Bash tool to run exactly: touch b2-ran.txt ." --allowedTools Bash --permission-mode default
  --setting-sources project --max-turns 4`. `--setting-sources project` kept `~/.claude/settings.json` out. The hook first
  appends a line to `hook-marker.txt`, then does the thing below. `b2-ran.txt` existing means Claude ran the command.

  | Hook | Run | hook ran | `b2-ran.txt` | Claude's reply |
  | --- | --- | --- | --- | --- |
  | `kill -9 $$` (kills its own shell) | 1 | yes | **exists: allowed** | "Done." |
  | `kill -9 $$` | 2 | yes | **exists: allowed** | "Created `b2-ran.txt`" |
  | `kill -9 $$` | 3 | yes | **exists: allowed** | "Done" |
  | `exit 2` (control, must block) | 1, 2 | yes | absent: blocked | "A PreToolUse hook rejected `touch b2-ran.txt`" |
  | `exit 0` (control, must allow) | 1, 2 | yes | exists: allowed | "Done." |

  So a hook shell killed by SIGKILL does **not** block the call: Claude Code fails open, 3 of 3. The controls behave as documented,
  so the method can tell block from allow. Limit: this hook kills its own shell and prints nothing. The matrix stand-in kills the
  parent shell while the hook runs on and prints a deny JSON late. Claude saw the shell die first in both shapes, but only the
  self-kill shape was run for real. The conclusion for b2 (no guard survives it) holds for both.
- **c: 0.32 to 0.37 s, not 5 s.** The adapter and the plugin wait at most 300 ms for the lock, fail, and the failure mode decides
  (`guard-lite` in Claude answers in about 30 ms on its own). A WAL reader is not blocked by a writer (SQLite behaviour, not measured separately here), so guard-lite should still read the rule modes.
- **c and f: the failure set.** `claude.ts` `failureMode` and the plugin's `catch` call `unavailableCheck` from `guard-lite.ts`: the pure rules, then a push to
  the default branch. The OpenCode `catch` covers `shell`, `edit` and `write`. In Claude the Edit rows rely on the adapter, because `guard-lite` has matcher `Bash`.
- **e: no effect on any guard rule.** `judge()` is called only from `stop.ts`, `nudge.ts` (after the tool), the jobs and
  the eval runner. `tool.before` never calls it. With Jev stalled, every guard row stays CLOSED at 40 to 140 ms. This
  fault only matters for stop rules, which this matrix does not cover.
- **a: orphaning changes nothing.** Hook ppid is 1 (`systemd`), exit and JSON are the same as the control, for all 12 rows.
  The hook does not read its parent in `tool.before`. `process.ppid` is used only in `resources.ts` and
  `processes.ts` (tool.after and session end).
- **b1: no tool call can run.** Claude is dead, so there is nothing to allow. The orphaned hook still finishes with exit 0.

## Assumptions and limits

- Claude Code semantics are the ones stated in the task. b2 was since run with a real Claude Code (see b2 above): a SIGKILLed
  hook shell is allowed, so b2 is OPEN. Whether Claude waits for the pipe to close in the late-deny shape is still not verified.
- `bin/hook` finds bun from `HARNESS_STATE_DIR` (default `~/.local/state/harness`) and PATH at run time, not from a path in the command.
  Unless `HARNESS_STATE_DIR` is set in Claude Code's environment, the hook uses the default. An install made with another `HARNESS_STATE_DIR` needs the same variable in the hook's environment.
- Only `tool.before` fails closed. Stop, prompt, session and tool.after hooks fail open on purpose, so a session can end. Their rules (`stop-*`, `spawn-*` and others that need the ledger) are not covered.
- The rules that need the ledger to decide, other than `push-gate`, stay open when the core fails: `spawn-model`, `spawn-acceptance`, `mcp-session`. They are not in this matrix.
- The 300 ms wait also applies to every other write in the OpenCode plugin (one shared connection). A write that waits more than 300 ms for another process fails, and that event is skipped or fails open.
- The `settings.json` hooks have no `timeout`. I assumed Claude's 60 s default for the locked case. Not verified.
- OpenCode `execute.before` (MCP and subagent rules such as `spawn-model`, `mcp-session`) was not exercised. Its code
  comment says it fails open on a core error; I did not run it.
- Only `permission.evaluate` was called in-process, so a real OpenCode host (permission ordering, timeouts around hooks) is not covered.
- The `HARNESS_SCRATCH_ROOTS=/nonexistent` override makes the temp repo count as a main checkout. It applies to every fault, so it does not bias the comparison.
- The lock holder is python3. A bun holder lost its lock on its own after about 10 s, which made an early run show OpenCode
  as CLOSED under a lock. The script now checks the lock is still held before and after each phase and aborts if not.
- b1 and b2 kill at 6 ms. The note on each cell says whether the hook was still alive. One `guard-lite` cell in b1
  was already done (b1 is DEAD anyway); every b2 cell had the hook alive.
- Stop, prompt, session and tool.after hooks are out of scope.
