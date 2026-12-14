# HANDOFF: harness

Updated: 2026-12-11, `main` `82df46a` (PRs #41, #44), applied live as `764db831` (apply `01M9JXMF1M4ZQAF33AGR74Z9QN`)

## 2026-12-14: `--admin` never bypasses red CI; `pr-stack` (`gate-admin-stack`)

- **What changed:** `checkMergeCi()` in `harness/src/worktree/command.ts` refuses a `gh pr merge ... --admin` while any PR check is failing or pending. It decides without Jev, and the message names the checks and points to `--auto`. Without `--admin`, nothing changes. The new rule `pr-stack` (`harness/src/shell/prstack.ts`, wired once in `harness/src/policies/table.ts`, registered in `registry.ts`, mode enforce) denies `gh pr create` to `main` in `ChamberlainGroup-myQ-Shared/bt-hub` when the branch's units (`services/<x>`, `libs/<x>`, `apps/<x>`, `.sre/tf/<x>`, taken from `git diff origin/main...HEAD`) overlap an open PR to `main` that was updated in the last 72 h and whose head commit `HEAD` does not contain. The deny message gives the rebase and `--base` commands.
- **Allowed:** `--base` set to another branch, the `stack-exempt` label, and any lookup failure, which fails open.
- **Why:** 6 of 45 PRs checked merged with `--admin` over red CI. Agents opened competing PRs on the same service. The bt-hub twin is the CI check `hubctl ci stack-overlap` (bt-hub #2296).
- **State:** Applied live as `d117705e` (apply `01M9TNSYYKC4999PCK0H1PE84Q`). This branch is stacked on #78 (`verify-runs-acceptance-on-docs`), because the applied tree includes it. Verify with `cd harness && bun test tests/merge-ci-gate.test.ts tests/sec-l03-push.test.ts`.

## 2026-12-14: verify runs acceptance commands on docs-only diffs (`verify-runs-acceptance-on-docs`)

- **What changed:** `verify()` in `harness/src/proof/verify.ts` now takes the `docs only` green shortcut only when `!o.commands.length` (no acceptance commands given). When acceptance commands are given on a `.md`-only diff, `verify()` runs them and records their reruns instead of short-circuiting green.
- **State:** Implemented and committed on branch `verify-runs-acceptance-on-docs`; not yet merged or applied live. Verify with `cd harness && bun test tests/verify-docs-only.test.ts`.

## 2026-12-11: wrap_up verifier gate (`verifier-gate`)

- **What changed:** `spawn()` in `harness/src/policies/table.ts` now appends a `verifier.spawned` journal row for the parent session on `tool.before` of an allowed `verifier` subagent spawn (swallowing ledger errors so spawns never fail). `wrapUp()` in `harness/src/policies/wrapup.ts` refuses after a `worker.verified` row with `outcome='green'` in the session unless a `verifier.spawned` row has a higher `seq` or `no_verifier_reason` is provided. `harness/src/mcp/agent.ts` exposes optional `no_verifier_reason` on `wrap_up`.
- **State:** Implemented and committed on branch `verifier-gate`; not yet merged or applied live. Verify with `cd harness && bun test tests/verifier-gate.test.ts tests/wrap-up.test.ts`.

## 2026-12-11: verify drops undeclared new test files (`verify-drops-new-tests`)

- **What changed:** Unified `TEST_GLOBS` in `harness/src/proof/verify.ts` (re-exported by `harness/src/policies/worker.ts`) to match the `general` deny list in `~/.config/opencode/opencode.jsonc`. `verify()` now drops test files present at head but absent at base during worker re-runs unless declared in `testsIntended` (`TESTS-CHANGED:`). `summaryOf()` reports `Tests changed by worker:` (up to 5 paths) when non-empty and omits `VERIFIER_NEXT` for `docs only` bundles. `spawn.ts` contract text now states workers run tests freely and never write or edit test files.
- **State:** On `main` as `be7cf5b`, applied live (apply `01M9K7C063DXW12KWYBT56F031`). Live proof: a worker that added `tests/test_cheat.py` through shell got verdict red (bundle `01M9K7KAEKRXP3S60A3D7WEVJG`) with `Tests changed by worker: tests/test_cheat.py`.
- **Gotcha:** a worker contract needs a `WORKTREE:` line. Without it verify runs in the parent session's repo, and an acceptance `cd` into another repo runs the live files unprotected.

## 2026-12-11: security hardening is live

- **State:** PR https://github.com/acastro2/alex-skills/pull/41 merged as `23d97a4`. Harness change `764db831` applied: `readlink -f ~/.local/state/harness/current` ends in `applied/764db831...`. The main checkout `~/.agents/skills` is at `23d97a4`, so the skill-script fixes are live too.
- **Contents:** 52 of the audit's 54 confirmed findings (report: `~/security-audit-skill/alex-skills/run-1/REPORT.md`). Behavior changes and safe forms: `harness/README.md` section 15. Regression suite: `harness/tests/sec-l0*-*.test.ts`.
- **Proof:** harness suite 490 pass, 0 fail on the merged tree. `bun src/eval/guard.ts --fixture labeled-v2.jsonl` (c): 0 regressions over 100 live safety denies. Replay of a 30,000-call real-corpus sample: `29946 unchanged, 54 changed`, 0 allow->deny (54 label-only). Live check after apply: a shell write into `~/.config/opencode/bin` is denied `harness-config-write` (the old harness allowed it). The `gh pr merge` grant was bound to the PR head SHA.
- **CI (done 2026-12-11):** PR https://github.com/acastro2/alex-skills/pull/44 merged as `82df46a`: actions pinned to commit SHAs, `permissions: contents: read`, household denylist in its own job. Its first run printed `::warning::HOUSEHOLD_DENYLIST secret is not configured`, so the scan still does not run. **Open (Alex):** add the `HOUSEHOLD_DENYLIST` repo secret if the scan should run. The acastro2 `gh` token now has the `workflow` scope.
- **Open:** `harness_status` now reports `integrity.ok=false` with old `killViolations` ("row has no start time"). These are historical rows, all older than the apply. Lane l08 made `auditKills()` also check `heavy.killed` / `heavy.escalated`, so old janitor rows now show. No new violation after the apply.
- **Open:** `guard.ts` check (d) p95 latency fails on this host under load for old and new code alike. Re-run on a quiet host.
- **Not verified live:** macOS Touch ID path, a real AWS SSO login, a browser cookie jar, OpenCode `steer` delivery.
- **Do not:** use replay diff alone to judge a guard change. It cannot see deny->allow; always run `guard.ts` (c) too.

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
