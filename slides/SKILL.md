---
name: slides
description: "Build executive, impact, CTO/exec, and quarterly review slide decks end to end: source verification, audience check, tight copy, Ops Console HTML generation, Builder Hub slides upload, and sharing. Use for slides, deck, presentation, impact deck, CTO/exec deck, quarterly review, or Builder Hub slides; for .pptx file mechanics use pptx."
---

# Slides

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call carries the whole round. The recommended option goes first, and its description carries the why. Do not add a "type your own answer" option: the tool adds it. A decision with one plausible answer is not a question, so decide it and say why. Where this skill defines its own review or answer format, that format wins. If the host has no question tool, use `❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

This skill owns deck workflow, content discipline, HTML assembly, and delivery. Pair it with sibling skills for the parts they own:

| Concern | Skill |
| --- | --- |
| Prose tone and plain wording | [alex-voice](../alex-voice/SKILL.md) |
| Visual tokens, slide sizes, colors | [ops-console-design](../ops-console-design/SKILL.md) |
| Isometric system drawings | [ops-console-scenes](../ops-console-scenes/SKILL.md) |
| `.pptx` file creation and edits | `pptx` |

When Alex asks for a `.pptx` or gives one to edit, this skill still owns the content: run the exec-deck rules and the pre-share checklist, then build the file with `pptx`. `pptx` is synced from claude.ai, so never copy or rename it here.

Default target is **Builder Hub slides**: self-contained HTML with `<section class="slide">` elements at `1920x1080`. Builder Hub detects 2 or more slides as a `presentation` artifact, renders PNGs server-side, and provides PDF export.

## References

- Read [references/exec-deck.md](references/exec-deck.md) before drafting any CTO, executive, impact, or quarterly review deck.
- Read [references/export-and-share.md](references/export-and-share.md) before uploading, sharing, exporting `.pptx`, or capturing PNGs for Slack.
- Run [assets/deck-template.py](assets/deck-template.py) to generate `section.slide` HTML from a JSON spec (`--example` writes a sample deck).

## One-shot workflow

Run these eight steps in order on every deck:

1. **Gather data with sources.** Pull numbers from primary sources (git logs, prod logs, M365, Jira), never stale summaries. Refresh on the day you share and record each "as of" timestamp.
2. **Confirm audience and title.** Look up the recipient and sponsor in M365 or the directory before drafting. State who the deck is for and who presents it.
3. **Fill template JSON.** Structure slides to match `assets/deck-template.py` (`cover`, `data`, `pipeline`, `split`, `cards`, `list`, `bullets`, `closing`). Leave unconfirmed dates, owners, or goals empty or marked `[PLACEHOLDER]`.
4. **Build HTML.** Build any isometric scenes first with `ops-console-scenes`, then run `python3 assets/deck-template.py --input deck.json --output deck.html --scenes scenes/out/scenes.fragment.html`.
5. **Run render and layout check.** Open in a `1920x1080` viewport, confirm every slide ends above `1022` px (above the 58 px footer), check `text-wrap: balance` headings for lone orphan words, and confirm scenes audit clean.
6. **Upload as presentation.** Run `bt artifact create --file deck.html --content-type text/html --filename deck.html --retention persistent` (or `bt artifact update <id> ...`).
7. **Share.** Inspect grants with `artifact___get`, resolve user IDs with `identity___lookupPrincipals`, and call `artifact___share` with `access: "people"` and explicit viewer grants.
8. **Report with links.** Return the Builder Hub artifact URL, the "as of" window for every metric, any caveats or exclusions, and any remaining `[PLACEHOLDER]` items.

## Pre-share checklist

Run this check before handing any deck link to Alex or a recipient:

- [ ] Audience name, role, and title verified against M365 or directory.
- [ ] Every metric tied to a primary source with an explicit "as of" date.
- [ ] Estimates lead with the floor; spend attribution is strict with untied remainder shown.
- [ ] Sponsor vision and asks kept verbatim unless a rewrite was requested.
- [ ] No invented dates, owners, or next steps; gaps left blank or highlighted as `[PLACEHOLDER]`. Do not fill next steps from leftover facts (hiring, rejected proposals, open threads).
- [ ] Slide copy passes: claim-with-number title (decision title on next-steps, goals and ask slides), 1 big stat per panel, 3 to 4 short bullets max, no paragraphs.
- [ ] At most one isometric scene per slide, placed inside the box it explains, with tiles large enough for glyphs (`>= 16` px).
- [ ] Every slide ends above `1022` px with balanced headings and no clipped text.
- [ ] Builder Hub `artifact___share` grants verified for every intended viewer (not left `private`).
- [ ] If Slack PNGs were requested, `slack_read_channel` confirms the posted message with all files attached.
