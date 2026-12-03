# projects-curator evals

Read this before you run any eval here so you do not leak org data or touch live Jira and Confluence.

- Run `trigger-evals.json` with `python3 scripts/run_triggers.py --skill projects-curator <out-dir>`.
- Run behavior evals in `evals.json` and `files/` with `python3 projects-curator/tests/run_iteration.py <iteration-dir> --runs 2`. This compares `with_skill` (the live skill) against `old_skill`, which snapshots the skill at `--ref` (default `HEAD`).

## Safe-run rules

- Each run invokes `claude -p` with `--strict-mcp-config --tools "Skill,Read"` in its own process group. It has no shell and no Atlassian MCP, so a run cannot touch Jira or Confluence. Check that no `claude` process remains after a run.
- Both configs deny access to the real ledger `curated.json` and this folder, because the ledger holds org facts and this folder holds the expectations. Check `timing.json` to confirm `real_ledger_reads` is empty.
- All fixtures use a made-up org named "Acme". Never put a real site, key, page id, or name in `files/`, because this folder is force-added to a public repo.
- Store iteration directories under `~/.agents/skill-workspace/alex-skills/projects-curator/`, never in this repo.
- Grade yes-or-no expectations with Jev at [eval-grading.md](../../jev/references/eval-grading.md), and grade exact strings in code. Eval 1 expectation 2 for `edit_entry,3,` and eval 2 expectation 1 for `P1` are code checks.
