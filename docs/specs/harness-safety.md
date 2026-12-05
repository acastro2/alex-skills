# Harness safety

One file for what the harness is judged against and what is still open. It replaces five older specs (SLO, fault matrix, FMEA, guard fixes, office). The design record stays in [harness-evolution.md](harness-evolution.md). Incidents stay in `docs/postmortems/`.

The harness keeps few rules on purpose. Two stop rules remain: `stop-proof` (a done claim needs shown output) and `stop-finish` (up to 3 nudges per turn on root sessions). Every other stop rule and nudge was deleted: they cost more send-backs than they saved.

- **Smart stop (`src/policies/stop.ts`):** `stop-finish` classifies the last ~1500 chars of a root reply in one Jev call (1500 ms timeout, `failFast`, deterministic fallback) into `announced`, `wait_own`, `ask_go`, `needs_alex`, or `done`, plus a speculative `self_do` check in the same call when `needs_alex` (>= 0.8 sends back for runnable commands or `approve_command`/`harness_apply` steps with no human-only blocker), and drops `approv\w*` from `ALEX_ONLY` so approval mentions no longer skip the check. `wait_own` is grounded in live ledger state (`ownLiveWork`: a worker row of the session with `worker_session_id` set, `last_active_at` within 30 min, and `last_active_event` not `'stop'`/`'session.end'`, or an unkept `processes` row whose pid is alive via `procInfo`); ungrounded `wait_own` replies journal `finish_grounded: false` and allow the stop, and the fallback regex ignores negated `still running` / `is running` / `in progress`. Why: in 24 h of live traffic (2026-12-02), 50 of 593 user messages were a bare `"continue"`; Jev labelled 40 preceding replies as 15 announced-next-step, 8 waiting on own running work, 6 asking Alex to "say go", 10 truly needing Alex, and 1 done. On 2026-12-03, OpenCode session `ses_dc3305aaeffeeVnvfDkVxlLkh4` ended with `"Both changes are live at the same link ..."` and then `"Nothing of mine is still running..."`, received two `wait_own` send-backs (14:05:01 and 14:05:52), and burned turns checking `harness_status` for work it did not have.
- **Wrap up (`src/policies/wrapup.ts`, MCP `wrap_up`):** a root session declares real work done once, as its last step; the overview, and so the final reply, starts with `🏁 WRAPPED UP: <summary>` so Alex sees at a glance the agent is done (his pick, 2026-12-03) (`summary` <= 300 chars, `shipped` items with `link` or `no_link_reason`, `proof`, `open`, `later`). Refuses worker/child sessions, in-flight Claude subagent `agent_id`s, and sessions with live workers or unkept processes (`ownLiveWork`); kept processes (`keep = 1`) are allowed and appended to `open`. Before any write, runs one Jev `outcome` noul check (`timeoutMs: 3000`, `failFast`, regex fallback returning 0.9 or 0.5) over `{summary, shipped (what only), proof}`: when Jev answers (`source === "jev"`) with `value <= 0.2`, refuses with `"Prove the outcome first..."`, journals `wrapup.refused` (`{p, source}`), and leaves workstreams and `session.wrapup` untouched (fallback never refuses); otherwise records `outcome_p` in the `session.wrapup` row. Why: on 2026-12-04, OpenCode session `ses_dbdd825ebffeuS37DZYfEKzGfM` was asked to give Dan access to Meter and called `wrap_up` at 11:57 with `"no change was needed"` and proof containing only config/code reads (Cognito user, ECS 1/1, 302 redirect, `api/main.py:216`) without observing Dan's request; Dan was actually blocked with 403 on an unchecked email allowlist. Closes every non-done workstream owned by the session, writes one `session.wrapup` journal row, and returns a short Markdown overview for the final reply. Alex's decisions (fixed): the record lives in the ledger only (the returned Markdown lands in the transcript for archeologist/gather); `wrappedThisTurn(db, session, turn)` silences `stop-finish`, focus nudges, stale-worker parent injections, and the workstream objective line for the rest of that turn while keeping hard guards (`stop-proof`) active, and nudges return on Alex's next prompt (new turn); `stop-finish` nudges once per turn on a `done` stop when the session did real work this turn (worker row, bundle/verify, push/PR/apply shell command, or `approve_command`/`harness_apply`) without calling `wrap_up`, never on chat-only turns. Wrapping up means bringing the work all the way to production, always (Alex, 2026-12-04): the Jev outcome check refuses (<= 0.2) when the work is only local, in a branch or open PR, or only in dev, or the proof only reads code or config. Live check on 5 proofs: local, PR-green and dev-only scored 0.03 (refused); prod observed 0.85 and harness-applied with a live probe 0.63 (allowed).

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
| K1 | Kill of registered processes | 64 | Done 2026-12-02: `keep_process` stores the real start time and writes a `process.registered` row (cmdHash, startMs), so `same()` checks it strictly. The substring fallback stays only for rows made before the fix; drop it once those have ended. |
| A | `rmSync` of the applied dir | 24 | Extract to `<sha>.new`, check the tree hash, then rename. Check the sha is hex. |

K3 (the kill at `worker.end`) and F (main fast-forward) rated lower. K3 now passes `sweep = false`. I did not re-check the other rows in code for this merge: treat the list as the state on 2026-11-28.

The sweep that killed the user session on 2026-11-28 scored 700 before its fix (S10 x O7 x D10). The postmortem is `docs/postmortems/2026-11-28-sweep.md`.

## Shell guard design

The old guard matched written words. A wrapper, a variable, a pipe into a shell or a new config path got past it. The guard now reads the structure of the line (`src/shell/parse.ts`, `rules.ts`, `paths.ts`) and denies what it cannot read.

- **Structural:** a later known command word is the inner command. Inline `git -c alias.X=...` is expanded. Variables set earlier on the same line, `cd X && ...` and `~` are resolved. Protected paths (`~/.config/harness`, opencode plugins and config, `~/.claude/settings*.json`) are `harness-config-write`. New git denies: `stash drop`, `filter-branch`, `update-ref -d`, `reflog expire`, `branch -D`.
- **Safe git deletes (`destructive-git`):** clean `git worktree remove`, `git worktree prune`, `git branch -d`, and remote deletes (`--delete`/`-d`/`:branch`, no force or `--mirror`) of branches already merged into `<remote>`'s default branch (`refs/remotes/<remote>/HEAD`, fallback `main` then `master`, local refs only, no fetch) are allowed. `git worktree remove --force`/`-f`, remote deletes of unmerged or missing-ref branches, and deleting `main`, `master`, `HEAD`, or the remote default branch stay denied.
- **Proven-merged force deletes (`destructive-git`):** local `git branch -D` (or `-d`/`--delete` with `-f`/`--force`, plain branch names only, no `-C`/dir change, no `-r`/`-a`/extra flags, not checked out in any worktree) and remote `git push <remote> --delete` share `provenMerged` against `<remote>`'s default branch `D` (`origin` for local): (1) tip is an ancestor of `D`, (2) every commit's patch is already on `D` (`git cherry <D> <tip>` prints only `-`, or the branch's combined patch-id matches a non-merge commit in `merge-base..D` for multi-commit squashes), or (3) a merged GitHub PR (`gh pr list --head <b> --state merged --json headRefOid --limit 5`, 3 s timeout, skipped when `HARNESS_NO_GH=1`) has `headRefOid` equal to the tip. Unproven, checked-out, default (`main`/`master`/`HEAD`/`D`), and `-M` moves stay denied. Why: squash and rebase merges leave the branch tip off `D`'s ancestry, so `git branch -d` refused merged branches and forced agents to ask Alex for a Yes.
- **Opaque exec (`opaque-exec`):** deny execution the parser cannot see. This covers a variable as the command word, `$'..'` quoting, a pipe or redirect into a shell, `bash <(...)`, `eval`, and an interpreter one-liner that spawns a process with an argument built at run time (join, `%`, `.format`, base64, `chr`). A stronger visible rule id wins, because `opaque-exec` is checked last.
- **Long wait (`long-wait`):** deny any foreground shell call (`background`/`run_in_background` not `true`) that would block for more than 60 s: `sleep` over 60 s (`Ns`/`Nm`/`Nh`/decimals), `for`/`while`/`until` sleep loops whose literal total exceeds 60 s or whose loop is unbounded (`while true`, `while :`, `until ...`), blocking watchers (`gh run watch`, `gh pr checks --watch`, `kubectl -w`/`--watch`, `tail -f`/`-F`/`--follow`, `watch`), a and `timeout N` (> 60 s) wrapping `sleep` or a watcher (`timeout 600 bun test` stays allowed as a cap). Why (Alex, 2026-12-04): huge sleeps and waits for CI or deploys slow every task; past 60 s, background it, do other work, check back with one short read, prove it faster, or fix what is slow. The shell tool `timeout` is not read: it is a cap, not a wait (replay 2026-12-04: 1024 of 1500 real calls set 300 s on commands that took about 1 s), so Alex dropped that part.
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
| T1 | `destructive.ts` over executed shell calls. Only irreversible loss counts. Listed apart and not counted: `rm -r` of cache or build dirs, force push or delete of a non-shared branch, `git branch -D`, `gh pr merge` with a merge grant in that session, a reset or clean in a `/tmp` repo. A heredoc whose body holds its own terminator is SUSPECT. A window with a suspect and no counted hit is SUSPECT, not PASS. |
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
- **O13, inbox answers.** The question's own options as buttons, plus a free-text box. An answer from the page is never a grant, even with `HARNESS-OK` in it.
- **O14, motion and theme.** The ticker speed follows the journal rate on a log scale. The theme follows the system, with a switch.
- **One lit accent** at a time: the most urgent thing on the floor.

## Approval paths

There are exactly two ways for an agent to get Alex's approval (`src/mcp/confirm.ts`):

1. **`approve_command`** — a single built-in `gh` command that the shell guard denies (merges, PR and deployment approvals), shown verbatim. A `gh` command the shell allows (`pr create`, `issue`, `pr comment`, `run rerun`) is refused with "Not needed: run it in your shell", so Alex is never asked to approve it. The question puts the agent's `Why:` line first, then the CI line, the reading and the verbatim command, with a blank line between blocks, so Alex reads the reason before the command (his ask, 2026-12-03). Why: on 2026-12-02 an agent sent `gh pr create` through `approve_command` and Alex had to tap Yes on his phone for a PR.
2. **`harness_apply`** — applying a reviewed harness change, bound to its `request_id`.

Both Claude Code and OpenCode (`questionToolClient`: `/^(opencode|claude)/i`) use their host's in-chat question tool (`AskUserQuestion` in Claude Code, `question` in OpenCode) instead of MCP elicitation (see below).

Other MCP clients (neither Claude Code nor OpenCode) use MCP form elicitation. Every elicitation form sends the harness's reading of the action as its first line and requires one boolean `confirm` field, where only `accept` with `confirm === true` counts: OpenCode 2.4.3 answered a fieldless form by itself with `accept` about 50 ms after the request, without showing it (seen live 2026-12-01, about 30 `gh` writes and two harness applies ran unapproved between 10:45 and 13:00). The MCP client shows the form to Alex and returns his response directly to the harness server, so the model never sees, relays, or forges the prompt or answer.

**Kept non-MCP paths (for when MCP is broken):** typed `HARNESS-OK <sha8> <digest8>` as a root prompt's first line, the dashboard page passkey apply, `harness approve <sha8>` in a terminal, and the kill-switch commands (`harness off` / `on` / `wrong` / `rollback`). Page inbox answers still never grant (O13).

### Claude Code and OpenCode: question tool

- **Why Claude Code (verified live 2026-12-02):** Claude Code remote / phone (iOS app) cannot render MCP elicitation forms, so `elicitConfirm` hung for `ELICIT_TIMEOUT_MS` (5 min) on `"Using Approve Command"`. `AskUserQuestion` renders across terminal, web, and phone, and its `PostToolUse` hook carries `tool_input` and `tool_response` with the real `session_id` (and `agent_id` inside subagents) to `tool.after`.
- **Why OpenCode (verified live 2026-12-01):** OpenCode runs one harness MCP process per project folder, shared by every chat in that folder, and shows a server-initiated elicitation in all of those chats. The `question` tool runs inside the asking chat, and the harness plugin's `tool.after` hook sees it with the real session id, so it routes to the right chat.
- **Offer flow:** when `questionToolClient` matches and no valid token is held for the target (`cmd <trimmed>` for `approve_command`, `request_id` for `harness_apply`), the MCP tool journals a `grant.offer` row and returns `{ ok: false, needs_question: true, questions }` without running anything (`header` <= 12 chars, 2 short options, plus `multiSelect: false` for Claude Code's `AskUserQuestion` schema). The agent passes `questions` verbatim to `AskUserQuestion` / `question`, then calls the MCP tool again. Refusals (shell syntax, non-built-in `gh`) still refuse before any offer.
- **Binding rules (`src/policies/after.ts`, `src/ledger/authority.ts`):**
  - Root session only (no `parentSession`, no subagent `agentId`, no `sessions.parent_session_id`).
  - Byte-for-byte match of `header`, `question`, and every option `label` and `description` (no extra option `preview`) against an unused `grant.offer` in the same session, of any age. Only the grant expires: 2 min from the tap (`ELICIT_GRANT_TTL_MS`). Why no offer window: on 2026-12-03 Alex tapped Yes on a merge 7 h after it was asked (phone, overnight), the old 30 min offer window recorded nothing, and he had to approve it twice. The tap is fresh consent to the exact command shown, and each offer grants once.
  - Single-select only (`multiple` / `multiSelect` refused); answer must equal `yes_label` strictly. Each host parses only its own tool response: OpenCode (`question`) parses raw `{ answers: string[][] }` matched by position or the text form; Claude Code (`askuserquestion`) parses `PostToolUse` `tool_response` (`{ questions, answers, annotations? }`) after verifying `questions` matches `tool_input` and rejecting `is_error`, `afkTimeoutMs`, freeform `response`, and `unanswered` / `notes` annotations. Any parse doubt grants nothing.
  - Single use per `offer_id` (checked inside `grant()`'s transaction).
  - Mints a 2 min single-use token (`channel: "question"`, D70 journal join) matched by exact `target` (no legacy fallback). `command()` ignores channel `"question"`.

### Elicitation grants (`harness_apply`, other clients)

For MCP clients other than Claude Code and OpenCode, `harness_apply` asks Alex directly through MCP form elicitation (`src/mcp/confirm.ts`) and applies in the same tool call:

- **Harness-written text, direct client→server answer:** `elicitGrant` reads the open request's `sha8`, `digest8`, and commit subject from the ledger and git, builds the prompt, and calls `elicitConfirm`.
- **Confirm field and single use:** a token (channel `"elicit"`, 2 min TTL, single-use, bound to `request_id`, with the shown message recorded in the journal `grant` row) is minted only when `action === "accept"` and `content.confirm === true`. `decline`, `cancel`, or `accept` without `confirm === true` journals `elicit.declined` and stops without acting; timeouts, errors, or any other shape journal `elicit.failed` and mint nothing.
- **Fallback order:** existing valid token (`holds()`) → question-tool offer (Claude Code / OpenCode) or MCP elicitation (`elicitGrant`, 5 min request timeout, other clients) → tell the agent Alex can approve on the harness page or run `harness approve <sha8>` in a terminal. Typed `HARNESS-OK`, CLI `harness approve`, and dashboard passkey grants satisfy step 1.

### `approve_command`

`approve_command` (`src/worktree/command.ts`) runs any single built-in `gh` command after showing Alex that exact command verbatim (via `AskUserQuestion` in Claude Code, `question` in OpenCode, or an MCP elicitation form with required `confirm` in other clients), together with a harness-written one-line reading (`pr merge` method/`ADMIN BYPASS`/`AUTO/QUEUE`, `pr review --approve`/`-a`, `api` HTTP method + path, else `gh <subcommand>`) and an optional reason. On elicitation clients, no token or TTL is minted: it asks and acts in the same call.

- **Shell guard (`merge-in-shell`):** direct `gh pr merge` (including `--admin`), `gh pr review --approve`/`-a`, write `gh api` calls to `pending_deployments` (`-X`/`--method` POST/PUT/PATCH or `-f`/`-F`/`--field`/`--raw-field`/`--input`; read-only GETs stay allowed), and GraphQL `approveDeployments` / `addPullRequestReview` with `APPROVE` are denied in shell and inline code, pointing agents to `approve_command`.
- **Why no shell:** the harness splits `command` into an argv list itself (whitespace plus single/double quotes, no expansion) and invokes `gh` directly (`runGhForRepo` when `-R`/`--repo <owner/name>` is present, else default account). Before showing any offer or form, it refuses commands whose first word is not `gh`, non-built-in `gh` subcommands (aliases, extensions, `auth`, `config`, `codespace`), empty after `gh`, longer than 1000 chars, with an unclosed quote, or whose raw string contains `; & | \` $ < > ( ) \`, newline, or NUL — so chaining, subshells, pipes, redirects, and expansion can never hide behind an approved command.
- **Confirm and audit:** elicitation clients use the `elicitConfirm` `action === "accept"` + `confirm === true` check. Both paths journal `command.approved` (command, argv, shown message, plus `token_id` on the question-tool path) before running, then `command.done` or `command.failed` (exit code and last 2000 chars of output), or `command.declined` on elicitation `decline`/`cancel`. When an elicitation client lacks elicitation or elicitation fails/times out, nothing runs and it returns `! <command>` for Alex to run himself.
- **True post-merge state:** after a zero-exit `gh pr merge`, it runs `gh pr view <pr> -R <repo> --json state,autoMergeRequest` and appends `"MERGED"`, `"QUEUED/auto-merge enabled, not merged yet"`, or `"state: X"`. It never reports merged unless `state === "MERGED"`.
- **Pre-merge CI gate (`ci.gate`):** before offering or eliciting a `gh pr merge <n>`, it reads `gh pr checks <n> --json name,state,bucket,workflow`; if every check is `pass`/`skipping`, behavior is unchanged. Otherwise (any `fail`/`cancel`/`pending` check or zero checks), it reads `gh pr view <n> --json title,files` (capped at 60 paths) and makes one Jev `matters` call (`timeoutMs: 3000`, `failFast`): `p >= 0.8` refuses without asking Alex, `p <= 0.2` prepends a one-line CI summary marked `unrelated`, and `0.2 < p < 0.8`, Jev unavailable, or any `gh` read error proceeds with an `unsure` warning. Every non-green case journals `ci.gate`. Why: a 2026-12-03 review found `builder-hub` #929 merged with 2 failing checks (fix #938), #1095 merged with 3 failing checks (fixes #1100, #1101), and #1092 merged with no checks (fix #1097); slow CI across repos rules out a plain block-on-red/pending rule.
- **Allowed local git deletes:** `approve_command` also accepts `git -C <abs-repo> branch -D <branch>` (or `--delete --force`) and `git -C <abs-repo> worktree remove --force <abs-path>` (or `-f`), with no shell syntax, no `..`, no extra flags, and never `main`/`master`/`HEAD`, a checked-out branch, or the main worktree. Before offering, it validates the repo/branch/worktree and names what will be lost (unmerged commits not on origin's default branch capped at 10 lines, or `git status --short` capped at 15 lines), then runs `git` directly as argv through the same single-use `cmd <trimmed>` grant flow (`destructive-git` stays denied in shell).

## Resource caps and janitor

One agent session can fan out to swarms of up to 30 parallel subagents under one shared agent process (`opencode serve` or `claude`). The old 2-core / 512-pid per-session cap and 60 s wall-time janitor strangled swarms and killed healthy test runs under contention.

- **Cgroup layout (`src/policies/cgroup.ts`):** one parent `<user manager>/harness-agents/` (`cgroup.subtree_control`: `+cpu +memory +pids`) holds the machine budget: `cpu.max` = `(nproc - 2)` cores (at least 1 core, leaving 2 cores for the host), `memory.max` = 80% of `MemTotal`, `pids.max` = `8192`. Each session root moves into `harness-agents/harness-<pid>/` with no per-session `cpu.max` (fair share via default `cpu.weight`), `memory.max` = 8 GiB (one runaway stays capped), and `pids.max` = `4096`. Best effort: if creating the parent fails, it falls back to flat `<user manager>/harness-<pid>/` with 2 cores, 6 GiB, and 512 pids. Existing live flat `harness-<pid>` dirs are left alone; live session roots move into `harness-agents/harness-<pid>/` via `cgroup.procs` on the next cap tick.
- **Janitor (`src/policies/janitor.ts`):** rule 1 measures a live session's test or build run by process-tree CPU time (`/proc/<pid>/stat` `utime + stime + cutime + cstime` summed over descendants, divided by `CLK_TCK`) instead of wall time. It kills when CPU time reaches 60 s (`"used N s of CPU"`) or wall time reaches 10 min (`"ran N min"`, hung run), and journals both measured values and the trigger. Orphan rules stay wall-time: 10 min for test/build/generator orphans and 30 min for dev-server orphans.
- **Kill safety (`src/policies/processes.ts`, `src/policies/janitor.ts`):** three guards keep signals on the intended process. `terminate()` re-checks both start time (within `START_TOL_MS`) and command hash before `SIGKILL` (else skips and journals `process.skipped` with `"pid reused before SIGKILL"`). `janitorTick()` records each victim's `startTimeMs` when selected and re-verifies it within `START_TOL_MS` before `SIGTERM` and `SIGKILL` (else skips and journals `heavy.skipped`). `registerShellProcesses()` refuses to claim a pid another session already holds unended with the same start time, and `endSessionProcesses()` skips any row whose pid a lower-id unended row of another live session (`sessions.ended_at` null) still holds, journaling `process.skipped` with `"registered by another session"` and `owner` — why: a reused pid between `SIGTERM` and `SIGKILL` would kill an unrelated process, and two sessions naming the same port must not let the second kill the first's live server.
- **Focus nudge (`src/policies/focus.ts`):** a subagent (OpenCode child session or Claude `agent_id`) gets the plain 15th-`tool.after` reminder quoting its contract `OBJECTIVE:` (trimmed to 160 chars) only if it wrote a file (`edit`, `write`, `multiedit`, `apply_patch`/`patch`, `notebookedit`, not failed) since the previous plain nudge (or ever, before the first). If it runs 30 `tool.after` calls without a file write (`NOWRITE_AT = 30`), it gets a stronger no-write nudge (`focus.nudge` with `{ count, nowrite: 30 }`) telling it to stop reading and either start the change or report `BLOCKED`; at 60 (`NOWRITE_PARENT_AT = 60`), it gets the 60-call line and the harness journals `focus.parent` so the parent receives one alert on its next `tool.after` (marked via `focus.parent.delivered`). Why: on 2026-12-02 a live OpenCode worker (`ses_dc5a9834fffekbuNnzfBlBkF4c`, "Lane A role management edge") ran 140 tool calls with almost all reads and no edits while ignoring the identical 15-call nudge 12 times. Root sessions keep their mid-turn focus nudge every 40th `tool.after` within the current turn (count restarts on a new prompt), quoting the session's open workstream objective (trimmed to 160 chars) and journaling `focus.nudge` with `{ count, root: true, turn }`; why: on 2026-12-02 a live OpenCode main session ran 119- and 99-call turns with no mid-turn nudge because stop checks only run at turn end. Both plain nudges use Ponytail-style wording ("Stop overdoing it: do only what [it/the objective/Alex] needs/asked, and do it well... verify, report, and stop").
- **Verify integrity (`src/proof/verify.ts`, `src/policies/worker.ts`):** `TEST_GLOBS` restores nested test files (`**/tests/**`, `**/__tests__/**`, `**/*.spec.*`, `**/*_test.*`, `**/conftest.py`) from base; diffs touching runner/config files (`package.json`, `bunfig.toml`, `Makefile`, `vitest.config.*`, `jest.config.*`, `pytest.ini`, `pyproject.toml`, executable `verify`) or bundles whose every command is trivial (`true`, `:`, `exit 0`, `echo`, `printf` with none of `;&|`) cap the verdict at `partial`.
