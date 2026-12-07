---
name: desk
description: Alex's daily desk, one run for his three outcomes. TODO keeps every promise someone made to him or he made to someone, with who, what, due and a source link, in one Slack canvas plus a daily DM when something is due. Project management keeps the initiative board, Jira epics and tickets, wiki pages, Ops Console executive view, engineering newsletter, and weekly manager report email true from verified evidence. Lessons distills sessions, scribe notes, and comms into Obsidian Bard/ notes, copies authored deliverables to Evidence/, and manages Bard/Ideas and Bard/Specs. Use when Alex runs /desk, asks for his TODOs or what he owes, says a promise is done, asks for his weekly report or 1:1 prep, project board maintenance, daily truth-up, wiki pass, portfolio view, or engineering newsletter, or asks to run /desk lessons or /bard, capture lessons, sweep sessions into notes, save an idea to Bard/Ideas, or spec one in Bard/Specs. Not for a design spec or doc in a code repo.
---

# desk

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. Where this skill defines its
own review or answer format, that format wins. If the host has no question tool, use
`❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

One skill for Alex's three outcomes. Each pillar loads only its own reference, so private notes,
personal promises and org-visible writes never share a prompt.

```mermaid
flowchart LR
  I[intake<br/>one cursor per source] --> T[TODO: promises<br/>built]
  I --> P[project management<br/>built]
  I --> L[lessons<br/>built]
```

| Pillar | Status | Reference |
|---|---|---|
| TODO: promises, a Slack canvas, a due DM | built (phase 1) | [todo.md](references/todo.md) |
| Project management: Jira, wiki, weekly email, newsletter | built (phase 2) | [pm-board.md](references/pm-board.md) (board, Jira, wiki, newsletter, daily pass), [pm-weekly.md](references/pm-weekly.md) (weekly email) |
| Lessons: knowledge notes, blog material | built (phase 3) | [lessons.md](references/lessons.md) |

Every source, its call, and its cursor: [intake.md](references/intake.md).

## Modes

| Ask | What runs |
|---|---|
| `/desk` (default, daily) | Intake for the TODO sources, then the TODO pass, end to end |
| "what do I owe", "my TODOs" | Read `promises.json` and answer; no intake |
| "done <n>", "drop <n>" | Close promise n with Alex's word as the evidence, then rewrite the canvas |
| "move Todo.md over" | The one-time migration in [todo.md](references/todo.md) |
| `/desk weekly`, "weekly report" | Follow [pm-weekly.md](references/pm-weekly.md) |
| `/desk daily` board pass, `--maintain`, `--newsletter`, `--audit`, `--view` | Follow [pm-board.md](references/pm-board.md) with that mode |
| `/desk --spend`, "AI spend report" | Follow [pm-spend.md](references/pm-spend.md) |
| `/desk lessons`, `/bard`, "capture lessons", "sweep sessions into notes" | Follow [lessons.md](references/lessons.md) |
| `/desk idea <text>`, "save this idea" | Follow [lessons.md](references/lessons.md) Ideas mode |
| `/desk spec <idea>`, "spec this idea" | Follow [lessons.md](references/lessons.md) Specs mode |

## Paths

- Data: `<vault>/Desk/` (`state.json`, `promises.json`). The vault is `$OBSIDIAN_VAULT`, or the one the
  `obsidian` CLI reports. Private: never copy it into a repo.
- Store script: `python3 ~/.agents/skills/desk/scripts/desk.py --dir <vault>/Desk <command>`. It owns every
  rule that must not drift: cursors never move back, one promise per source link, the Now cap of 7, one DM
  per day. Never edit the JSON by hand or by heredoc.

## Hard rules

1. **Only promises.** Someone asked Alex to do, answer, decide or provide something, or Alex promised
   someone. Each has who, what and a source link; the due date when one was said. Ideas, hygiene, agent
   follow-ups and meeting invites are not promises.
2. **Close on evidence, never on a guess.** A reply in the same thread, a merged PR, a ticket moved to
   done, or Alex saying so. The evidence is stored with the promise.
3. **Jev `state` is redacted** (roles, never names; no quotes, links, ids or channel names). Jev runs
   outside the company.
4. **Nothing org-visible.** The canvas and the DM go to Alex only.
5. **Report coverage.** One line per source: `searched, N hits`, `unavailable — <reason>`, or
   `not searched — <why>`. A 0 from Slack, Teams or mail on a working day is a coverage failure.
