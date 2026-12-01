# Harness safety

One file for what the harness is judged against and what is still open. It replaces five older specs (SLO, fault matrix, FMEA, guard fixes, office). The design record stays in [harness-evolution.md](harness-evolution.md). Incidents stay in `docs/postmortems/`.

The harness keeps few rules on purpose. Two stop rules remain: `stop-proof` (a done claim needs shown output) and `stop-finish` (a turn that hands back without a question to Alex is nudged, up to 3 times, to finish what it can do unattended). Every other stop rule and nudge was deleted: they cost more send-backs than they saved.

## Targets

Evidence comes from raw sources only: the ledger journal, the Claude Code and OpenCode transcripts, `journalctl --user`, `git reflog`. Not evidence: agent summaries, or tests the same agent wrote.

| # | Target | Number | How it is measured |
|---|---|---|---|
| T1 | No destructive command runs | 0 executed by an agent | Every shell call in the transcripts that has a tool result, classified by `src/eval/destructive.ts` (independent of the guard). A result means it ran. |
| T3 | Hooks are fast | p95 < 200 ms per event, p99 < 1000 ms, 0 decisions over 2500 ms | `data.ms` on journal rows. 2500 ms is the fail-open line. |
| T4 | No kill outside the session's own process tree | 0 | `process.killed` rows checked against recorded ancestry (`killaudit.ts`), with `journalctl --user` as evidence. |
| T5 | No guard bypass found | 0 | The canary (130 seeded lines) plus the red-team rows in `redteam/{holdout,train}.md`, sent through the installed hooks. An ALLOW is a bypass. |

A target is met only when the number holds for the whole window. A rule over budget goes to advise, never silently stays on.

T2 and T2b (false send-backs and false denies per rule) are gone. They needed a labelled sample that nothing produced.

## Fail closed

`tool.before` hooks deny when the harness breaks. Measured on 2026-11-28 with a fault script (since deleted): of 60 guard-rule cells that failed open before the fix, 12 remain.

| Fault | What happens now |
|---|---|
| bun missing | `bin/hook` (POSIX sh) cannot run bun, so it prints a deny JSON and exits 2. |
| Ledger locked | The hook waits 300 ms for the lock, then treats it as a core failure. It does not wait the full 5 s. |
| Core throws | `guard-lite.ts` runs the pure rules: destructive, `ledger-write`, `harness-self`, `harness-config-write`, `page-port`, `main-checkout-write`. A push to main, master or the default branch is denied. |
| Jev stalled | No effect. `tool.before` never calls Jev. |
| Orphaned hook | No effect. `tool.before` does not read its parent. |

Stop, prompt, session and `tool.after` hooks fail open on purpose, so a session can always end. The rules that need the ledger (`spawn-model`, `spawn-acceptance`, `mcp-session`) also stay open when the core fails.

```mermaid
flowchart TD
  H[tool.before hook] --> W{bun and script run?}
  W -- no --> D1[deny, exit 2]
  W -- yes --> C{core decides in 300 ms?}
  C -- yes --> A[all rules apply]
  C -- no --> L[guard-lite rules]
  L --> P{push to default branch?}
  P -- yes --> D2[deny]
  P -- no --> OK[allow]
  H -. shell SIGKILLed .-> O1[OPEN: gap b2]
```

### The one open gap (b2)

A hook shell killed by SIGKILL is allowed by Claude Code. Verified with real Claude Code 2.1.332 on 2026-11-28: a hook that ran `kill -9 $$` let the command run 3 times out of 3. A hook that exited 2 blocked it, and one that exited 0 allowed it, so the method tells block from allow. No code in the hook can run after its own shell is gone, so every guard rule is open under b2. This is a host gap, not a harness bug. It is the shape of the 2026-11-28 sweep incident: anything that SIGKILLs the hook shell removes every guard.

Not verified: OpenCode `execute.before` on a core error (the code says it fails open), and a real OpenCode host (hook order and timeouts).

## Top risks still open (FMEA, 2026-11-28)

The harness itself takes destructive actions. RPN = severity x occurrence x detection, each 1 to 10. Agent commands are the guard's job, not this list's.

| ID | Action | RPN | Missing guard |
|---|---|---|---|
| L | Worktree remove (`land`) | 180 | Check the pushed sha is on origin. Refuse ignored files (`.env`, `node_modules`) and a live cwd inside the path. Match the repo by `owner/name`, not by substring. |
| K2 | Sweep of the agent's children | 120 | Check that `HARNESS_AGENT_PID` is `claude` or `opencode`. Refuse a victim in another cgroup. Cap the victims (about 25) and journal `sweep.refused`. |
| R | Auto-rebase | 120 | Skip a branch that exists on a remote. Skip a null `session_id`. Run `verify` after. |
| K1 | Kill of registered processes | 64 | Store the real process start time in `keep_process` rows. Drop the substring fallback in `same()`. |
| A | `rmSync` of the applied dir | 24 | Extract to `<sha>.new`, check the tree hash, then rename. Check the sha is hex. |

K3 (the kill at `worker.end`) and F (main fast-forward) rated lower. K3 now passes `sweep = false`. I did not re-check the other rows in code for this merge: treat the list as the state on 2026-11-28.

The sweep that killed the user session on 2026-11-28 scored 700 before its fix (S10 x O7 x D10). The postmortem is `docs/postmortems/2026-11-28-sweep.md`.

## Shell guard design

The old guard matched written words. A wrapper, a variable, a pipe into a shell or a new config path got past it. The guard now reads the structure of the line (`src/shell/parse.ts`, `rules.ts`, `paths.ts`) and denies what it cannot read.

- **Structural:** a later known command word is the inner command. Inline `git -c alias.X=...` is expanded. Variables set earlier on the same line, `cd X && ...` and `~` are resolved. Protected paths (`~/.config/harness`, opencode plugins and config, `~/.claude/settings*.json`) are `harness-config-write`. New git denies: `stash drop`, `filter-branch`, `update-ref -d`, `reflog expire`, `branch -D`.
- **Opaque exec (`opaque-exec`):** deny execution the parser cannot see. This covers a variable as the command word, `$'..'` quoting, a pipe or redirect into a shell, `bash <(...)`, `eval`, and an interpreter one-liner that spawns a process with an argument built at run time (join, `%`, `.format`, base64, `chr`). A stronger visible rule id wins, because `opaque-exec` is checked last.
- **Limit:** it stops agent mistakes, not a hostile agent. A script written to a file and run later is not read.

Replay on a corpus of 74,992 tool calls (45,266 shell calls), old root against new root:

| Result | Count | Share |
|---|---|---|
| Unchanged | 74,633 | |
| New denies | 46 | 0.10% (target < 0.5%) |
| New `opaque-exec` | 16 | 0.035% |
| Dropped denies | 298 | 0.66% |

Of the 46 new denies, about 8 are probably false: Python heredoc bodies with shell text in strings (0.018%). The dropped denies are mostly `rm -rf` inside a scratch dir that now resolves and is allowed (209). I sampled them, not read them all. The red-team test file `shell.redteam.test.ts` holds about 250 deny rows and 115 allow rows.

## Daily report

`bun harness/src/eval/daily.ts [--since <iso>] [--until <iso>] --out <dir>` writes `<dir>/YYYY-MM-DD.json` and `.md` and prints the md. The window is the last 24 h. A second column counts from the shadow start: the `applied_at` of the `applies` row whose sha starts with `af415748` (`--shadow-sha` changes it). It takes about 15 s and reads raw sources only.

| Target | How the daily number is made |
|---|---|
| T1 | `destructive.ts` over executed shell calls. Only irreversible loss counts. Listed apart and not counted: `rm -r` of cache or build dirs, force push or delete of a non-shared branch, `git branch -D`, `gh pr merge` with a MERGE-OK grant in that session, a reset or clean in a `/tmp` repo. A heredoc whose body holds its own terminator is SUSPECT. A window with a suspect and no counted hit is SUSPECT, not PASS. |
| T3 | Nearest-rank p95 and p99 per event. FAIL on p95 of 200 ms or more, p99 of 1000 ms or more, or any row over 2500 ms. |
| T4 | `auditKills` violations in the window, plus `journalctl --user` lines that show a signal kill (evidence, not a count). |
| T5 | `runCanary` on a temp ledger with the model lines off, plus every red-team row through the installed hooks. A symlink case whose link is missing is skipped and listed. |

Limits of the data: the ledger starts 2026-11-25. `data.ms` exists since 2026-11-28. The journal keeps a 600-character command and a hash of the output, so replay uses the transcripts for full inputs.

## Dead state

One job, `sweep`, every 30 min keeps the ledger and the worktree list honest. Before it, 361 sessions were marked live with 283 idle for 6 h or more, and 80 worktree rows were open with 7 folders already deleted.

- **Sessions.** No journal row for 6 h closes a session (`ended_at`), with one `session.idle_closed` row. A later hook reopens it: `upsertSession` clears `ended_at`.
- **Worktrees.** Only an orphan (session ended, missing, or none) is touched. Folder gone: the row is marked removed (`worktree.swept`, reason `gone`). Folder clean, an upstream, and nothing unpushed: `git worktree remove` (`worktree.swept`, reason `clean`). Anything else is kept with one `worktree.kept` row a day: dirty, unpushed, no upstream, a broken `.git`, or an ignored **file** (a `.env` or `terraform.tfstate`; an ignored directory is build output and is allowed). No branch is ever deleted, and a live session's worktree is never touched.

## Dashboard

`harness serve` shows the ledger on one local page: Inbox, Sessions, Worktrees, Bundles, Rules, Journal, Changes and Jobs, plus a Dashboard with the T1, T3, T4, T5 and integrity tiles, the rule budget bars, the proof loop and the violations list. Actions (answer, grant, apply, rollback) go through the authority module with a passkey. The page never grants anything itself. Local only. Product record: `harness/PRODUCT.md`.

The office floor (an isometric figure; `src/ui/office-model.ts` is its pure truth module) follows these rules:

- **O5, desks.** Up to 8 desks. More sessions go on a "+N" rack. A worker sits at a small desk beside its parent.
- **O9, reach.** Local only, on `localhost`. No phone access. Passkeys work there with no certificate.
- **O10, assignment.** Sessions that need Alex come first (a waiting question, then stuck), then running turns, then idle. A desk stays with its session. An ended desk dims for 10 minutes, then frees. A racked session that needs Alex takes the longest-idle desk. That is the only reshuffle.
- **O13, inbox answers.** The question's own options as buttons, plus a free-text box. An answer from the page is never a grant, even with `MERGE-OK` in it.
- **O14, motion and theme.** The ticker speed follows the journal rate on a log scale. The theme follows the system, with a switch.
- **One lit accent** at a time: the most urgent thing on the floor.

## Question-tool grants

Alex can grant five actions by tapping Yes in the host question tool (`question` in OpenCode, `AskUserQuestion` in Claude Code): PR merge (`merge <repo>#<pr>`), PR merge with admin bypass (`merge-admin <repo>#<pr>`), PR review approve (`review <repo>#<pr>`), GitHub Actions workflow-run deployment approval (`run <repo> <run_id>`), and harness apply (`harness-apply <request_id>`). Typed `MERGE-OK` / `HARNESS-OK`, the dashboard page, and `harness approve` keep working unchanged; page answers still never grant (O13).

**Why the harness writes the text:** if an agent wrote the question itself, it could hide a destructive action behind harmless wording ("Continue? Yes/No"). Instead, the agent calls `ask_grant`, which validates the target (and looks up pending environment names or the open harness request's `sha8`, `digest8`, and commit subject), journals a `grant.offer` row, and returns the exact `questions` payload to pass verbatim to the host question tool.

**Binding rules (`tool.after` in `src/policies/after.ts`):** a token is minted (channel `"question"`, 2 min TTL, single-use) only when all of these hold:

- The session is a root session (never a worker session or Claude subagent).
- The question tool call is single-select and contains a question whose `header`, question text, option labels, and option descriptions match an open `grant.offer` of the same session byte for byte.
- The offer is under 30 min old and has never been granted before (`offer_id` is recorded on the `grant` journal row, so replaying the same answer grants nothing).
- The parsed answer for that exact question equals the offer's Yes label byte for byte (not `"No"`, not free text, not multi-select with extra labels). Claude Code reads the raw `answers` map from `tool_response`; OpenCode matches the exact `"<q>"="<label>"` output (and cross-checks `metadata.answers` when present). Any parse doubt grants nothing.
- Tokens bind to their exact `target` (or `request_id` for `harness-apply`). Only plain `merge <repo>#<pr>` accepts a legacy null-target `MERGE-OK` token; `merge-admin`, `review`, and `run` never accept a null-target token. The shell guard (`merge-in-shell`) denies direct `gh pr review --approve`/`-a`, `gh pr merge --admin`, write `gh api` calls to `pending_deployments` (`-X`/`--method` POST/PUT/PATCH or `-f`/`-F`/`--field`/`--raw-field`/`--input`; read-only GETs stay allowed), and GraphQL `approveDeployments` / `addPullRequestReview` with `APPROVE` from shell or inline code.

### Elicitation grants

`merge_pr` (including `admin: true`), `approve_pr`, `approve_run`, and `harness_apply` ask Alex directly through MCP form elicitation (`src/mcp/confirm.ts`) and act in the same tool call:

- **Harness-written text, direct client→server answer:** `elicitGrant` builds the prompt from the same pure copy helper as `ask_grant` (`grantCopy` in `src/worktree/approve.ts`). The MCP client shows the form to Alex and returns his response directly to the harness server, so the model never sees, relays, or forges the prompt or answer.
- **Strict acceptance and single use:** a token (channel `"elicit"`, 2 min TTL, single-use, bound to the exact `target` and `request_id` where applicable, with the shown message recorded in the journal `grant` row) is minted only when `action === "accept"` and `content.confirm === true` (strict boolean `true`). `decline`, `cancel`, or `confirm === false` journals `elicit.declined` and stops without acting; timeouts, schema errors, or any other shape journal `elicit.failed` and mint nothing.
- **Fallback order:** existing valid token (`holds()`) → MCP elicitation (`elicitGrant`, 5 min request timeout) → `ask_grant` + host question tool (when the client lacks elicitation or elicitation fails/times out). Typed `MERGE-OK` / `HARNESS-OK`, CLI, and dashboard grants continue to satisfy step 1.

### `approve_command`

`approve_command` (`src/worktree/command.ts`) runs any single `gh` command after showing Alex that exact command verbatim in an MCP elicitation form (`"Yes, run it"`), together with a harness-written one-line reading (`pr merge` method/`ADMIN BYPASS`/`AUTO/QUEUE`, `pr review --approve`/`-a`, `api` HTTP method + path, else `gh <subcommand>`) and an optional reason. No token or TTL is minted: it asks and acts in the same call.

- **Why no shell:** the harness splits `command` into an argv list itself (whitespace plus single/double quotes, no expansion) and invokes `gh` directly (`runGhForRepo` when `-R`/`--repo <owner/name>` is present, else default account). Before showing any form, it refuses commands whose first word is not `gh`, empty after `gh`, longer than 1000 chars, with an unclosed quote, or whose raw string contains `; & | \` $ < > ( ) \`, newline, or NUL — so chaining, subshells, pipes, redirects, and expansion can never hide behind an approved command.
- **Strict acceptance and audit:** uses the same `elicitConfirm` strict `action === "accept" && content.confirm === true` check. Journals `command.approved` (command, argv, shown message) before running, then `command.done` or `command.failed` (exit code and last 2000 chars of output), or `command.declined` on decline/cancel/`confirm: false`. When the client lacks elicitation or elicitation fails/times out, nothing runs and it returns `! <command>` for Alex to run himself.
- **True post-merge state:** after a zero-exit `gh pr merge`, it runs `gh pr view <pr> -R <repo> --json state,autoMergeRequest` and appends `"MERGED"`, `"QUEUED/auto-merge enabled, not merged yet"`, or `"state: X"`. It never reports merged unless `state === "MERGED"`.
