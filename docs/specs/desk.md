# Spec: desk, one skill for Alex's three outcomes

Status: phases 1–4 built 2026-12-04. Owner: Alex.

## Why

Alex's role is now mostly engineering, and his outcomes are three: lessons he keeps, promises he must not
drop, and project upkeep. The skills that served them were cut by mechanism, not outcome: scribe records,
gather fetches, bard distills and runs a board, projects-curator keeps Jira, the wiki and a newsletter,
weekly-report writes the email. Each outcome spanned two or three skills, about 30,000 lines in all, and
the board in the middle (`Todo.md`) failed: 70 open items, the oldest from 2026-09-17, stale lines, in a
place Alex does not look, with no reminder.

## Decisions (Alex, 2026-12-04)

| # | Decision |
|---|---|
| D1 | One skill, a short router, three pillar references loaded only when that pillar runs |
| D2 | Mail, Teams and calendar come through one `ask-claude` call per run (no raw store, no `claude -p` machinery) |
| D3 | A TODO is a promise only: who, what, a source link, a due date when said; closed on evidence |
| D4 | TODOs live in Slack: one canvas rewritten in place, plus at most one DM a day for due promises. No bot app (not approvable soon) |
| D5 | Agents read lessons by searching the notes on demand (archeologist), not from an always-loaded file |
| D6 | Messages must not pile up. Slack tools cannot delete a message, so the list is a canvas and the DM is capped at one a day |

## Shape

```mermaid
flowchart TB
  subgraph IN[intake, one cursor per source]
    SL[Slack] & M[Teams + mail via ask-claude] & J[Jira] & G[GitHub] & SC[scribe notes] & H[harness shipped] & TX[transcripts]
  end
  IN --> R{desk router}
  R --> T[TODO: Slack canvas + due DM]
  R --> P[PM: Jira, wiki, weekly email, newsletter]
  R --> L[Lessons: Obsidian Bard notes]
```

## Phases

1. **Intake and TODO** (built): `desk/SKILL.md`, `references/intake.md`, `references/todo.md`,
   `scripts/desk.py`. Done when one real run files promises from Slack, Teams and mail, rewrites one canvas,
   and sends at most one DM.
2. **Project management** (built 2026-12-04): moved `projects-curator` (daily pass, weekly maintenance, newsletter, wiki pass)
   and `weekly-report` in as `references/pm-*.md`, reading harness `shipped` first. Review gate unchanged.
3. **Lessons** (built 2026-12-04): moved bard's distill (half-life filter, OKF notes, hubs, provenance) in as
   `references/lessons.md`; dropped the retired `Todo.md` board and task-lane parts; updated `archeologist` to point at `desk` (lessons pillar) for `Bard/` notes.
4. **Retire** (built 2026-12-04): retired `gather`, `bard`, `weekly-report`, `projects-curator`; updated README table, links, and skill references.
   Old data stays where it is (`~/.gather`, `Bard/`, `curated.json`).

## Open

- Slack sends as Alex; a self-DM may not ping his phone. Test pending (rate-limited 2026-12-04).
- `ask-claude` per run costs one Claude call and returns what Claude returns; quotes from mail and Teams are
  only as good as that.
