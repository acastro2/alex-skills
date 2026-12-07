# HANDOFF: harness

Updated: 2026-12-06 22:45 CST, HEAD d1cdc4a (record live applied state, jobs, and open safety gaps)

## Harness hardening & open safety gaps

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
