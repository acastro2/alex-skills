# Evals: desk (lessons pillar)

Trigger evals moved from the retired bard skill (2026-11-13). The near-misses are the skills
that border desk's lessons pillar: scribe (recordings), archeologist (history questions),
m365 (one mail), ticket-writer.

Safe-run rules (repo standard): `tests/lessons/run_triggers.py` runs each query as one
`claude -p --strict-mcp-config --tools "Skill,Read" --no-session-persistence`, in its own
process group. No run can reach the vault, M365, Jira, or Slack. Workspaces go under
`~/.agents/skill-workspace/alex-skills/desk/lessons/`, never in this repo.

    python3 desk/tests/lessons/run_triggers.py ~/.agents/skill-workspace/alex-skills/desk/lessons/triggers-1 --runs 2

The same runner covers the weekly and curator sets (`--set weekly`, `--set curator`); every set
must trigger `desk`, since weekly-report and projects-curator retired into it.

After a run, check `pgrep -fl 'claude -p'`, and remove the empty
`~/.claude/projects/...desk-lessons-triggers-*-cwd-*` folders that each query leaves behind.

A literal `/desk` or `/bard` query is a slash command, not a description test: `claude -p`
expands it without a Skill tool call, so the runner cannot see it (seen 2026-11-13). Use
natural phrases.
