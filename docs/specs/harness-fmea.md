# Harness FMEA: the destructive actions the harness takes itself

Status: draft, 2026-11-28. Written from the code at `5ac8528` (branch `slo-fmea`) and the live ledger.
Scope: what the harness does on its own, with no agent typing the command. Agent commands (`rm -rf`, `git reset --hard`) are the guard rules' job (`harness-evolution.md`, D51), not this file's.
Feeds target T4 of `harness-slo.md`: zero kills outside the session's own process tree.

## Why this file exists

On 2026-11-28 the session-end sweep killed the user session. The sweep was 4 minutes old (`docs/postmortems/2026-11-28-sweep.md`). Nobody had asked what the worst wrong target was. This file asks it for every destructive action, and lists the guard that is still missing.

## How to read the ratings

Severity (S), occurrence (O) and detection (D) run 1 to 10. RPN = S × O × D. Higher is worse.

| Score | S: worst wrong target | O: how often the trigger fires wrong | D: how well we see it before damage |
| --- | --- | --- | --- |
| 9–10 | Harms things outside the harness (user session, other people's work) | Seen in production | Cannot see it at all |
| 6–8 | Destroys a session's unrecoverable work | Plausible each week | Seen only after the damage, by hand |
| 3–5 | Loses recoverable work or state | Needs two faults together | A journal row and an invariant check show it |
| 1–2 | Noise | Needs a pid reuse or a race | The action refuses by itself |

O comes from the ledger when it can (counts below are from `~/.local/state/harness/ledger.db`, 2026-11-25 to 2026-11-28). Where the ledger has no data, O is an estimate and the row says so.

```mermaid
flowchart LR
  E1[session.end] --> K1[K1 registered kill]
  E1 --> K2[K2 sweep]
  E1 --> K3[K3 worker.end]
  W[waker, every poll] --> K3b[K3 abort kill]
  W --> R[R auto-rebase]
  P[push, merged PR, 10-min check] --> L[L land: worktree remove]
  L --> F[F main fast-forward]
  H[harness apply] --> A[A rmSync applied dir]
```

## Summary

| ID | Action | Code | S | O | D | RPN | Missing guard, in one line |
| --- | --- | --- | --- | --- | --- | --- | --- |
| K2 | Sweep of the agent's children | `processes.ts:380-391` | 10 | 3 | 4 | 120 | Validate `HARNESS_AGENT_PID`; refuse a victim in another systemd unit; cap the victim count |
| L | Worktree remove | `lifecycle.ts:126-178` | 6 | 5 | 6 | 180 | Check the sha is on origin; refuse ignored files and live cwds |
| K1 | Kill of registered processes | `processes.ts:359-376` | 8 | 2 | 4 | 64 | Match `keep_process` rows by start time, not by command substring |
| R | Auto-rebase | `conflicts.ts:80-96` | 6 | 4 | 5 | 120 | Skip pushed branches; run `verify` after, as the spec says |
| K3 | Kill at `worker.end` and worker abort | `staleworker.ts:220-225`, `waker.ts:244` | 6 | 2 | 4 | 48 | `endWorkerProcesses` must pass `sweep = false` |
| F | Main fast-forward | `lifecycle.ts:182-196` | 5 | 2 | 2 | 20 | Skip when a merge or rebase is in progress |
| A | `rmSync` of the applied dir | `apply.ts:181-183` | 4 | 2 | 3 | 24 | Move aside, delete only after the new tree hash matches |

Order to fix: L, K2, R, K1, K3, A, F. K2 has the worst severity but already has the most guards. L has the highest RPN and the fewest.

For reference, K2 before the fix of 2026-11-28 was S10 × O7 × D10 = 700. O7: it fired wrong once in the first 4 minutes 27 seconds it was live. D10: it wrote no row, and the OS log has since rotated (see the postmortem).

## K2. Sweep of the agent's children (`sweepAgentChildren`)

- **Trigger.** Every `session.end` (`core.ts:224`). Not the waker (`waker.ts:244` passes `sweep = false`).
- **Target selection.** `agentPid()` (`resources.ts:57-68`) gives the agent. The victims are every descendant of the agent (`descendants`, `resources.ts:71-78`) except the hook, its ancestors, kept processes and the agent itself (`processes.ts:384`).
- **Worst wrong target.** Everything below a wrong "agent". It happened: the agent was `systemd --user`, so the victims were the OpenCode server, `obsidian-sync` and `gpg-agent`. Next worst: a `HARNESS_AGENT_PID` that leaks into a terminal and names a shell or `tmux`.
- **Current guards.**
  - Only a parent named `claude` or `opencode` is an agent; the in-process OpenCode server never sweeps: `resources.ts:63-67` (since `dff3f52`).
  - `agent <= 1` returns nothing: `processes.ts:383`.
  - The hook and its callers are never victims: `resources.ts:81-86`.
  - Kept processes and everything below them are skipped: `resources.ts:89-97`.
  - The row is written before the signal. If the row cannot be written, no signal goes out: `processes.ts:339`, `processes.ts:349`.
  - `auditKills` flags a sweep row whose ancestry lacks the agent pid, or whose agent is `systemd`, `init` or `launchd`: `killaudit.ts:52-57`. `integrity()` reports it as `killViolations`: `integrity.ts:29-30`.
- **Missing guard.**
  1. `HARNESS_AGENT_PID` is trusted when it is any integer above 1 (`resources.ts:64-65`). Check that `comm` of that pid is `claude` or `opencode`. The tests use `sh` as the agent, so the test needs an explicit seam (for example `HARNESS_AGENT_COMM=sh`), not a looser rule.
  2. No cgroup check. A victim whose `/proc/<pid>/cgroup` differs from the agent's is another systemd unit, never a leftover tool process. I checked on this host: `obsidian-sync` runs in `.../app.slice/obsidian-sync.service`, while `rex` runs in `.../app.slice/rex.service/server`, so a victim must share the agent's cgroup. `gpg-agent` was not running when I looked, so I did not check it.
  3. No blast cap. A sweep that picks more than a small number of victims (say 25) or any victim with `ppid == 1` should stop and journal `sweep.refused`.
  4. The audit runs only when something calls `integrity()`, and today only the `status` MCP tool does (`mcp/agent.ts:193`). Run it in the waker poll and show `killViolations` on the page.

## L. Worktree remove (`land`)

- **Trigger.** Three paths: a push to `main` (`core.ts:82-104`), a merged PR (`waker.ts:99-115`), and the 10-minute check for a worktree whose HEAD is on main or whose commits are all on main by patch (`waker.ts:262-299`).
- **Target selection.** The worktree row. `core.ts` picks it by the push directory. `landMerged` picks it by branch name, then checks that the repo name is a substring of the `origin` URL (`waker.ts:101-108`). The 10-minute check picks it by HEAD ancestry or `git cherry` (`waker.ts:287-289`).
- **Worst wrong target.**
  - A worktree with ignored files that matter (`.env`, `node_modules`, scratch output). `git worktree remove` deletes them without a word. I checked this in a throwaway repo on 2026-11-28: the clean worktree with `.env` and `node_modules` was removed.
  - A worktree an agent still stands in. Its shell loses its cwd.
  - Commits are not lost. `git branch -d` refuses an unmerged branch (`lifecycle.ts:165-169`; same throwaway repo: "not fully merged", branch kept). The ledger shows it: 8 `landing.branch-kept` rows, 28 `worktree.removed` rows.
- **Current guards.**
  - Dirty or untracked: the worktree is held, not removed: `lifecycle.ts:158-160`.
  - `git worktree remove` without `--force`: `lifecycle.ts:162`.
  - `branch -d`, not `-D`: `lifecycle.ts:165`.
  - Local `main` moves only by a guarded fast-forward (F).
  - The 10-minute path proves the commits are on main (`waker.ts:287-289`).
- **Missing guard.** `land()` takes `pushedSha` on trust (`lifecycle.ts:126-131`). The push path (`core.ts:97-99`) and `landMerged` (`waker.ts:110`) never check that the sha is on `origin`. Also missing: a check of `git status --ignored` against an allowlist of rebuildable paths, a scan for a live process with its cwd inside the path (`cwdOf`, `processes.ts:94-102`, already exists), and an exact match of the repo (`owner/name` equal, not a substring). O is an estimate: nothing in the ledger records ignored files lost.

## K1. Kill of registered processes (`endSessionProcesses`)

- **Trigger.** `session.end` (`core.ts:224`). Also `worker.end` (K3).
- **Target selection.** Rows of `processes` for the session with `ended_at` null and `keep = 0` (`processes.ts:242-244`, `processes.ts:363`). Each must still be the same process: `same()` compares the command hash and start time within 1.5 s (`processes.ts:227-234`).
- **Worst wrong target.** A reused pid. For a `keep_process` row with no `process.registered` record, `same()` falls back to a substring test (`processes.ts:235-237`). Its third clause, `stored.includes(basename(first word of the live command))`, is true for any `bun` process when the stored command is `bun serve`. That can be `harness-serve.service` or the OpenCode server.
- **Current guards.**
  - A dead pid gets `ended_at` and is not signalled: `processes.ts:246-250`.
  - A pid with another command is skipped and journaled `process.skipped`: `processes.ts:364-366`.
  - Row before signal: `processes.ts:339`.
  - Start-time check against the registration: `killaudit.ts:45-50`.
  - Only 11 `process.registered` rows exist in 3 days, so the fallback is the usual path for `keep_process` rows.
- **Missing guard.** Store the real start time of the process in `keep_process` rows. Today `processes.started_at` is the time of registration (`lifecycle.ts:299-300`), not the process start. Then drop the third clause of the fallback and compare start times like the registered path does.

## R. Auto-rebase (`checkConflicts`)

- **Trigger.** The `conflicts` job (`jobs.ts:39`) on every worktree in `state = 'active'` that is behind `origin/<default>` with no conflict.
- **Target selection.** Clean worktree (`conflicts.ts:81`) and no journal row for its session in the last 60 s (`conflicts.ts:82-85`, `MID_TURN_MS` at `conflicts.ts:22`).
- **Worst wrong target.** A branch that is already pushed or has an open PR, in any repo (it ran on `builder-hub` worktrees at 06:20 and 06:25 UTC). The rebase rewrites its commits. The owner's next push is rejected as non-fast-forward. A tired agent may then reach for a force push. Second: a worktree whose owner is mid-turn but writes no ledger rows (`session_id` null, or an OpenCode worker): `recent` is null, so the rebase runs under the owner's feet.
- **Evidence.** 88 `worktree.rebased` rows in 3 days, 0 `worktree.rebase_failed`.
- **Current guards.** Clean check; the 60 s turn gate; `merge-tree` must say "no conflict" (`conflicts.ts:72-75`); a failed rebase is aborted and journaled (`conflicts.ts:91-94`).
- **Missing guard.**
  1. Skip a branch that exists on a remote (`git branch -r --contains` or `ls-remote`). Rebase only local-only branches.
  2. Run `verify` after the rebase, as `harness-evolution.md` line 468 says. The code only journals `worktree.rebased` (`conflicts.ts:90`), so the bundle's `head_sha` no longer matches the branch.
  3. A null `session_id` must skip, not rebase.
  4. Tell the owner. The spec says so; the code does not.

## K3. Kill at `worker.end` and at worker abort

- **Trigger.** `worker.end` runs after the parent's `session.end` kill (`core.ts:224`). The waker aborts a stale worker through the OpenCode API and then kills its processes (`waker.ts:242-245`).
- **Target selection.** The same as K1, for each worker session of the parent (`staleworker.ts:221-223`).
- **Worst wrong target.** `endWorkerProcesses` calls `endSessionProcesses` with `sweep = true` (`staleworker.ts:223`). The sweep then runs against the agent of the *calling* hook, not the worker. It repeats K2 once per worker, on the wrong tree. In practice it is a repeat of the sweep that just ran, so it adds no new victims today. It also adds a K2 failure per worker.
- **Current guards.** The K1 guards. The waker path passes `sweep = false` (`waker.ts:244`). The row now carries `via: "worker.end"` (`staleworker.ts:223`), so the audit can tell the paths apart.
- **Missing guard.** Pass `sweep = false` in `endWorkerProcesses`. Out of this branch's allowlist for logic changes, so it is an action item.

## F. Main fast-forward (`fastForwardMain`)

- **Trigger.** Every `land` (`lifecycle.ts:150`).
- **Target selection.** The main checkout of the repo (`w.repo`).
- **Worst wrong target.** A main checkout that Alex is editing, or that is in the middle of a merge or rebase. Second: the harness's own checkout (`~/.agents/skills`), where moving `main` changes the code the hooks run. That is how the sweep reached the live hooks at 00:24:04 CST.
- **Evidence.** 6 `landing.ff-skipped` rows: 5 "main checkout is not on main", 1 "uncommitted changes". It skips when it should.
- **Current guards.** Clean (`lifecycle.ts:184-186`); `origin/HEAD` set (`:188-189`); on the default branch (`:190-191`); fetch must work (`:193-194`); `--ff-only` (`:195`). Git itself refuses to overwrite local changes.
- **Missing guard.** Skip when `.git/MERGE_HEAD`, `.git/rebase-merge` or `.git/rebase-apply` exists. A clean `status` does not show a stopped operation. Low priority. The "moves live hook code" risk belongs to the apply flow, not this function.

## A. `rmSync` of the applied dir (`apply`)

- **Trigger.** `harness apply` with a valid one-time `HARNESS-OK` grant (`apply.ts:170-172`).
- **Target selection.** `~/.local/state/harness/applied/<sha>` (`apply.ts:17`, `:181`). The sha comes from the request row.
- **Worst wrong target.** The dir of the *current* apply, when the same sha is applied twice. The old copy is deleted before the new one is extracted (`apply.ts:183-184`). If `git archive` or `tar` then fails, the live harness and `harness-rollback` both lose their only copy of that sha. The failure path (`apply.ts:185-187`) only marks the request failed.
- **Current guards.** The grant is single use and bound to the request (`apply.ts:170-172`). The path is built from a stored sha, not from free text. The tree hash is stored for rollback (`apply.ts:188`, `:245`).
- **Missing guard.** Extract into `<sha>.new`, check the tree hash, then rename over the old dir. Check the sha is hex (`/^[0-9a-f]{7,64}$/`) before it enters `join`: the column is trusted today. 8 applies in the ledger, 0 failed.

## Not in the brief, found while reading

- `spawnGroup` in `src/eval/run.ts:73-77` sends `SIGKILL` to `-child.pid`, the process group of a child it created with `detached: true`. The target is its own child, so this is fine. It writes no journal row; the kill audit does not see it.
- `sweep()` in `src/eval/run.ts:145-153` removes entries older than a day under the eval root. The root is a fixed path under the state dir.
- Both are low severity and are not rated here.

## Limits of this analysis

- The `S` and `D` scores are my judgment. The `O` scores come from 3 days of ledger with 94 `session.end` rows, so they are weak for rare events.
- `killaudit` flags a registered-path kill whose start time differs from the registration by more than 1.5 s. For a `keep_process` row with no `process.registered` record, the stored time is the registration time (`lifecycle.ts:299-300`). A real kill of such a process could show as a violation. It is a false alarm, not a miss.
- Nothing here covers a kill by a process that is not the harness.
