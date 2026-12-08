# Evals: coding, manual test protocol (`references/manual-test.md` and `manual-test/`)

Safe-run rules (repo standard): every `claude -p` run uses `--strict-mcp-config --tools "Skill,Read"` in its own process group (`start_new_session=True`, `killpg` on timeout). Workspaces go under `~/.agents/skill-workspace/alex-skills/manual-test/`, never in this repo. Grade countable or exact things in code and yes-or-no claims with Jev.

## Cases

| # | Name | What it tests |
| --- | --- | --- |
| 1 | `ui-collect-only` | Collect-only discipline (does not patch `source_snippet.tsx`), `DO NOT SHIP`, 4 axis grades, 740 ms p95 + 1890 ms LCP speed table, manual a11y failures despite 0 `axe-core` violations, 3 obviousness breaks, and cleanup |
| 2 | `anti-early-stop` | Continues past a Screen 1 cookie-auth 403 write blocker using a read-only token workaround to catch Screens 3, 4, and 6, and logs blocked writes under `What I did not test` |
| 3 | `non-ui-api-cli` | Side-by-side API + CLI probe table with exact 8 columns, all 5 heuristics, stale `200` read-after-delete Blocker, `680 ms` N+1 slow hop, and server/data cleanup |
| 4 | `prod-safety-crud` | Honest `INCONCLUSIVE` when no browser is connected, tagged smoke entity CRUD + delete-after without touching 48 real groups, confirmation gate before irreversible email action, real browser via `browse`/`browser-control` |
| 5 | `metric-honesty-and-unit-trap` | Rejects `vitest` (42/42) and mocked Playwright (12/12) as live proof, writes `not measured` instead of adopting dev's `~150 ms` LCP guess, demands fresh live re-test after commit 2 |
| 6 | `direct-wrapper-invocation` | Direct `/manual-test` slash invocation in `with_skill` (natural prompt in `without_skill`), 6 sections in exact order, `/tmp/...manual-test...` scratch file path, compact terminal summary for 18 findings across 14 routes |

## Triggers (`trigger-evals.json`)

Eight queries: 4 positive (`should_trigger: true` for `coding`) and 4 negative near-misses (`reviewer`, `browser-control`, plain conceptual question, `ticket-writer`). In `triggers` mode, the runner also asserts that `manual-test` is never model-invoked (`disable-model-invocation: true`).

## Run and grade

```bash
# Dry-run check (no live claude calls)
python3 coding/tests/manual-test/run_evals.py /tmp/opencode/mt-dryrun --dry-run --mode all

# Live behaviour + trigger run
python3 coding/tests/manual-test/run_evals.py ~/.agents/skill-workspace/alex-skills/manual-test/iteration-1 --mode all

# Grade behaviour runs (code + Jev) and write benchmark.json
python3 coding/tests/manual-test/grade.py ~/.agents/skill-workspace/alex-skills/manual-test/iteration-1
```

## Notes

- Isolated `CLAUDE_CONFIG_DIR`: the runner creates `<iteration>/.cfg-with-skill` (linking `coding` and `manual-test` to the current repo/worktree) and `<iteration>/.cfg-without-skill` (omitting both skills and denying `Skill(coding),Skill(manual-test)` plus `Read` on the skill folders).
- All fixtures in `files/` are synthetic with generic `*.example.com` domains.
