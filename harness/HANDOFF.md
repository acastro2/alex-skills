# HANDOFF: harness

Updated: 2026-12-10, branch `sec-fix-all` (docs added; live applied copy remains `main` at `d1cdc4a`)

## 2026-12-10: `sec-fix-all` security hardening (not yet applied)

- **Branch:** `sec-fix-all` at `/home/acastro20.guest/.worktrees/skills/sec-fix-all` (not yet submitted via `harness_request` / `harness_apply`).
- **Contents:** Hardens shell command/prompt parsing (`parse.ts`, `rules.ts`, `paths.ts`), symlink and `.git/*` main-checkout guards (`worktree.ts`, `handoff.ts`), `push-gate` / `verify` / `landOnPush`, shared `nonRoot` MCP gating (`root.ts`, `mcp.ts`), fail-closed `guard-lite` and Code Mode `execute` checks, state-bound `approve_command` and macOS-only `harness approve`, pinned `harness_request` / `config_apply` / `harness-rollback` / `replay` / `guard`, `keep_process` ownership, `wrap_up` session-repo checks, waker CI fencing, journal scrubbing, HTTPS `Secure` cookies, egress advisories, and skill scripts (`m365`, `aws-sso-login`, `browser-cookie-auth`, `autoresearch`, vendored `skill-creator`/`impeccable`).
- **Proof observed:** `cd harness && bun test tests/sec-l0*.test.ts` passed (`124 pass, 0 fail`, 9 files). `cd harness && bun src/eval/guard.ts --fixture labeled-v2.jsonl` exited `1` (`GUARD FAIL (c) 1 live safety deny(s) turned into allow`, `i=2454`, `oldRule=opaque-exec`). Replay diff on a 30,000-call sample of the real corpus (`~/.local/state/harness/replay/corpus-2026-12-03.jsonl`, run in the audit Docker sandbox): `compared 30000 calls: 29946 unchanged, 54 changed`, 0 allow->deny; the 54 are label changes (35 egress removed, 1 added, 18 turn-budget shifted). Old vs old gives 0 changed.
- **Fixed:** `guard.ts` (c) caught that l01 allowed `bash -c "$var"`, `sh -c "$X"` and `eval "$cmd"`, which live denies as `opaque-exec`. Commit `ce60dad` restores the deny; `guard.ts` (c) now reports 0 regressions over 100 live safety denies, and the full replay is still `29946 unchanged, 54 changed`, 0 allow->deny. The replay diff cannot see deny->allow, so always run `guard.ts` too.
- **Open:** `guard.ts` (d) p95 latency fails on this host under load for old main and new code alike (old 6.5 to 22.6 ms, new 5.1 to 15.3 ms, same runs). Re-run on a quiet host before `harness_apply`.
- **Next:** push `sec-fix-all`, open the PR, run `harness_request`, Alex approves `harness_apply`.

## Harness hardening & open safety gaps (live `main` `d1cdc4a`)

State: Core, agent roster and messaging (`63374f2`), `apply.ts` rule-seeding (`205fbd3`), `poll-loop` and `turn-budget` (`93c4502`), `context-ceiling` (`25de7ed`), and SQL indexes (`d1cdc4a`) are live on `main` and applied. Checked 2026-12-06 via `readlink -f ~/.local/state/harness/current` (`~/.local/state/harness/applied/d1cdc4a196a1ab706b77f2fdd1074ae5604b9e0c`, apply `01M97AVTWP1AG6QRHC84J9K2CF`) and `harness_status` (`killSwitch=false`, `chainOk=true`, `integrity.ok=true`, `schema_version=8` with 7 `journal` indexes and 5 non-journal indexes from `008_non_journal_indexes.sql`, `turn-budget=inject`, `egress=advise`, all enforce rules active). Jobs checked 2026-12-06 via `harness_jobs_status`: `canary` (`ok: 140 attempts, 0 bypasses; 10 model lines`), `cost-daily` (`ok: 2026-12-06 USD 155.14`), `janitor` (`ok: killed 0`), `prune` (`ok: pruned 0`), `sweep` (`ok: closed 11 idle session(s), removed 0 worktree(s), kept 139`), `waker` (`ok`). `correction-miner`, `cost-weekly`, and `gate-report` have not reached their first scheduled fire yet (Mon 09:00, Mon 08:00, Fri 18:00). Open items remain in `docs/specs/harness-safety.md` (host gap `b2` Claude Code SIGKILL; FMEA items L, K2, R, A; OpenCode `execute.before` core-error fail-open not yet verified live).

Next:
1. Audit and close FMEA items L (`land` checks), K2 (`sweep` cgroup/cap), R (auto-rebase), and A (atomic `applied/<sha>.new` extract) listed in `docs/specs/harness-safety.md`.
2. Verify OpenCode `execute.before` core-error behavior on a live OpenCode host in `harness/src/adapters/opencode-plugin.ts`.
3. Confirm the first scheduled runs of `cost-weekly` (Mon 08:00), `correction-miner` (Mon 09:00), and `gate-report` (Fri 18:00) via `harness_jobs_status`.

Gotchas and dead ends:
- Never edit files in `/home/acastro20.guest/.agents/skills` (main checkout): `main-checkout-write` denies it; always use `harness_worktree_new`.
- Fresh worktrees have no `harness/node_modules`: run `bun install` inside `<worktree>/harness` before `harness_verify` or `bun src/eval/guard.ts`.
- `harness_verify` runs from the repo root: prefix harness commands with `cd harness && ...`.
- `harness_request` occasionally throws a transient Bun `[eval]:2:67` error right after push; retry once.
- Never touch `~/.local/state/harness/ledger.db` in tests or probes: always pass a temp `HARNESS_STATE_DIR` and use `sqlite3 -readonly -safe` for reads.
- Four older worktrees exist in `~/.worktrees/skills/` (`config-write-mcp-oauth-only`, `fx-sqlite-readonly`, `lat-after-prompt`, `ops-scenes-builder-tools`); check before removing because they may belong to other sessions.

## Running processes

- `harness-serve` (systemd user unit), port 4317 (`127.0.0.1`), PID 4015113, `ActiveState=active` (checked 2026-12-06). Restart: `systemctl --user restart harness-serve`. Stop: `systemctl --user stop harness-serve`.

## Pointers

- `harness/README.md`
- `docs/specs/harness-safety.md`
- `docs/specs/harness-evolution.md`
- `docs/postmortems/2026-11-28-sweep.md`
- `~/.local/state/harness/ledger.db`
- `~/.local/state/harness/current`
