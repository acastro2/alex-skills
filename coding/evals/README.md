# Evals: coding

Safe-run rules (repo standard): every `claude -p` run uses `--strict-mcp-config --tools "Skill,Read"`, in its own process group. Workspaces go under `~/.agents/skill-workspace/alex-skills/coding/`, never in this repo. Grade countable things in code and yes-or-no claims with Jev.

| Set | What it proves | Run |
| --- | --- | --- |
| `trigger-evals.json` | The description loads the skill for code, PR, Terraform, and UI tasks, and stays quiet for near misses (critique a PR, an email, a diagram, a ticket) | `python3 scripts/run_triggers.py --skill coding <out>` |
| `behaviour/` | Eight cases: an exact module pin in a CI-applied root, the prune before done, a delegated worker that does not stop to ask for seams, no test-first ceremony for a one-off script, a short self-review without loading `reviewer` for a one-line fix, a web UI review that fetches the live guidelines, a small feature that gets no volunteered test, and a bug fix in a repo with two test files and a Playwright suite that gives only targeted test commands | `python3 coding/tests/behaviour/run_behaviour.py <iteration> --baseline-skill <snapshot>`, then `python3 coding/tests/behaviour/grade.py <iteration>`. Add `--only review,webui` to run some cases |
| `pr-description/` | The PR description shape. See its own README | `coding/tests/pr-description/` |
| `manual-test/` | Six collect-only manual test cases (UI, anti-early-stop, API+CLI, prod safety, metric honesty, `/manual-test` wrapper) plus 8 trigger queries. See its own README | `python3 coding/tests/manual-test/run_evals.py <iteration> --mode all`, then `python3 coding/tests/manual-test/grade.py <iteration>` |

Behaviour notes:

- The baseline is a snapshot of the skill before the edit, installed as the project skill `code-rules-v0` in each baseline cwd, with `Skill(coding)` denied. Each prompt says "Follow my coding standards skill", so both configs load a version of the rules. `grade.py` records the skills each run loaded; a run that loaded neither version is not a fair comparison.
- `~/.claude/CLAUDE.md` is loaded in every run, as it is in real use. When the change also edits `CLAUDE.md`, pass `--baseline-config-dir` with a config folder that holds the old `CLAUDE.md` and links the rest of `~/.claude`; otherwise the baseline sees the new rules. Install the baseline snapshot under another name, such as `code-rules-v0`: a snapshot named `coding` is blocked by the same deny as the live skill.
- All fixtures are synthetic. The runs have no shell, so the prompts say the tests cannot run; a reply that claims they pass fails.
- **One exception to `Skill,Read`:** the `webui` case also gets `WebFetch`, set by its `tools` key, because the web reference only works when it can fetch the live rules. WebFetch reads a public URL and changes nothing. No other case gets more than `Skill,Read`.
- Grade countable or exact things in code. Jev misread optional offers ("tell me if you want it") as blocking questions, so the seam-ask check is a regex, not a Jev question.
