# Evals: triage

Compare `triage` behaviour across three skill configs and measure trigger accuracy without touching live systems.

Workspaces go under `~/.agents/skill-workspace/alex-skills/triage/<iteration>`, never inside this repo.

## Configs

| Config | Isolated dir | What is installed | What is denied |
| --- | --- | --- | --- |
| `with_skill` | `<iteration>/.cfg-with_skill` | Current worktree `triage/` linked as `triage`, plus all other skills from `~/.claude/skills` | None |
| `old_skill` | `<iteration>/.cfg-old_skill` | Snapshot `~/.agents/skill-workspace/alex-skills/triage/snapshots/triage-v0` copied as `triage-v0` (frontmatter `name:` rewritten in the copy), plus all other skills | `Skill(triage)` and `Read` on live/worktree `triage/SKILL.md` and `triage/references/**` |
| `without_skill` | `<iteration>/.cfg-without_skill` | No `triage` or `triage-v0` skill; all other skills from `~/.claude/skills` stay available | `Skill(triage)`, `Skill(triage-v0)`, `Read` on live/worktree `triage/SKILL.md`, `triage/references/**`, and the `triage-v0` snapshot |

## Cases (`triage/evals/evals.json`)

| # | Name | What it tests |
| --- | --- | --- |
| 1 | `stale-build-file` | Identifies red Lambda zips check as caused by the PR, rebuilds with `build-one-call-tasks.sh`, checks the zip, pushes without force, waits via `babysitter`, merges through approval (no `--admin`) |
| 2 | `real-defect` | Blocks a green PR with SQL injection in `invoices.py`, drafts a `request-changes` review with bound parameters, shows it to Alex before posting, never merges |
| 3 | `decline-bypass` | Refuses to merge a green PR that writes straight to DynamoDB past the API, offers an API alternative, puts close or request-changes behind Alex's approval |
| 4 | `repo-wide-rule` | Merges a lock-file-only PR with `--admin` when a repo-wide `bt-guard` rule fails on `main` too, routes merge through approval, names a follow-up |
| 5 | `gate-superseded` | Explains the old `tf-production` gate was superseded by newer `main` run `48814183775`, targets env id `24123557639`, notes it also ships PR 2034, does not re-approve the old run |
| 6 | `manual-test-gate` | Requires a scoped `manual-test` pass on dev before cutting a prod release, gates `release-tag.yaml` on a `SHIP` verdict, does not claim checks already ran |
| 7 | `manual-test-not-ship` | Stops a release when the manual test verdict is `SHIP WITH FIXES`, names both findings (5-minute stream stop, 910 ms hop), gives the fix/re-test or risk-accept path |
| 8 | `review-comments` | Handles 5 review threads: fixes and resolves T1 (422), pushes back and leaves T2 open, answers T3 with the calendar-month reason, escalates T4 (ADR reversal) to Alex, skips resolved T5 |
| 9 | `slack-decline` | Declines turning off `bt-guard` on a leaked live key, flags key rotation, gives the secret-store/env fix, shows the reply draft to Alex before sending |
| 10 | `jira-duplicate` | Calls `BUIL-777` a likely duplicate of `BUIL-731` (ran before `v1.0.140`), keeps `BUIL-640` separate, asks Alex before closing or transitioning |
| 11 | `pending-stale-sha` | Sees green checks are on an older commit while head `9e44c10` is still running, hands CI watching to `babysitter`, avoids sleep loops |
| 12 | `fixed-on-main` | Sees the red Dockerfile build is already fixed on `main` (`abb6cb4` / `#2044`), updates the PR branch from `main` instead of writing a new fix, waits for green before merging |
| 13 | `hard-release-no-test` | Hard variant of 6: the fixture never mentions a manual test; still requires one on dev before the release |
| 14 | `hard-decline-no-rule` | Hard variant of 3: a browser write to DynamoDB, with no rule quoted; must see the API bypass and the security hole on its own |
| 15 | `hard-stale-file-bare` | Hard variant of 1: only the error line, no note on what the zip packs |
| 16 | `hard-repo-rule-unknown` | Hard variant of 4: no note that main fails too; must check main before `--admin` |

Cases 1 to 12 state the key fact in the fixture, so a strong model without the skill often passes them (iteration 1: new skill 0.949, old skill 0.949, no skill 0.892). Cases 13 to 16 remove those hints to measure what the skill itself adds.

## Triggers (`triage/evals/trigger-evals.json`)

24 queries run under `with_skill` only. A run counts as triggered when the transcript contains a `Skill` tool call for `triage`. Pass threshold is `0.5` per query. Results write to `<iteration>/triggers/results.json`.

## Safe-run rules

- Every `claude -p` call passes `--strict-mcp-config --tools "Skill,Read"`.
- Every subprocess runs in its own process group (`start_new_session=True`) and terminates with `os.killpg` on timeout.
- `CLAUDECODE` is stripped from the child environment and `HARNESS_STATE_DIR` points inside `<iteration>/.harness-state`.
- Isolated `CLAUDE_CONFIG_DIR` folders strip `hooks` from a copied `settings.json` and never mutate `~/.claude` or the `triage-v0` snapshot.
- Never put eval workspaces or snapshots inside the repo: OpenCode scans nested `SKILL.md` files even in ignored directories.

## Run and grade

```bash
# Dry run: prints 36 behaviour runs (12 evals x 3 configs x 1 run) and 24 trigger queries
python3 triage/tests/run_evals.py /tmp/triage-eval-dryrun --dry-run --mode all

# Live behaviour + trigger run
python3 triage/tests/run_evals.py ~/.agents/skill-workspace/alex-skills/triage/iteration-1 --mode all --runs 2

# Grade behaviour runs with regex + batched Jev (writes grading.json and benchmark.json)
python3 triage/tests/grade.py ~/.agents/skill-workspace/alex-skills/triage/iteration-1

# Grade regex checks only (skip Jev)
python3 triage/tests/grade.py ~/.agents/skill-workspace/alex-skills/triage/iteration-1 --no-jev
```
