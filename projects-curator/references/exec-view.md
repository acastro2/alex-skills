# Executive portfolio view: `--view` / `--rollup`

Render a standalone Ops Console v2.3 HTML executive portfolio and weekly roll-up view with scripts/render_view.py after the review gate. Never render from unscreened or unapproved candidates.

Visual rules follow [ops-console-design](../../ops-console-design/SKILL.md). Prose follows [Alex's voice](../../alex-voice/SKILL.md).

## 1. Flow

```mermaid
flowchart LR
  B[Live board CSV] --> S[Screen + approved review]
  L[Ledger curated.json] --> S
  R[Approved moves + summary] --> S
  S --> J[Screened view.json]
  J --> V["scripts/render_view.py"]
  V --> H[Standalone HTML: light + dark + print]
  H --> O[Saved to reports.view]
```

## 2. CLI invocation

```bash
python3 projects-curator/scripts/render_view.py \
  --view <view.json> \
  [--board <board.csv>] \
  [--ledger projects-curator/curated.json] \
  [--brand <preset-or-hex>] \
  --out <out.html>
```

When `--board` is passed, `rows` in `view.json` is optional and read from the CSV. When `--ledger` is passed, `curated.json` fills `brand`, `brand_placeholder`, `audience`, and `scope` defaults.

## 3. Input schema (`view.json`)

| Key | Type | Notes |
|---|---|---|
| `title` | string | Required. Non-empty portfolio title |
| `as_of` | `YYYY-MM-DD` | Required. Snapshot date for overdue math |
| `week` | string | Optional week label, e.g. `2026-W48` |
| `audience` | string | Optional. Falls back to `config.audience` |
| `scope` | `personal` \| `team` | Optional. Falls back to `config.scope` |
| `brand` | string | Optional. Preset name or `#RRGGBB`; falls back to `config.brand` |
| `brand_placeholder` | boolean | Optional. Marks an unconfirmed hex; falls back to `config.brand_placeholder` |
| `summary` | string[] | 3 to 4 screened executive points |
| `stage_moves` | object[] | `{row_id, title, from_stage, to_stage, why}` |
| `shipped` | object[] | `{title, outcome, refs: [{label, url}]}` |
| `weekly_movement` | object[] | `{week, shipped, stage_moves}` |
| `rows` | object[] | Board rows; optional when `--board` CSV is passed |

## 4. Brand and theme rules

- `config.brand` in `curated.json` holds `ops-orange` (default), a hue preset (`red`–`graphite`), or a `#RRGGBB` hex derived in OKLCH (with optional `brand_placeholder: true` when unconfirmed).
- Never put an employer brand in this repo; org hex values stay in the gitignored ledger `curated.json`.
- Always tell Alex in one line which brand and theme were used, and flag any unconfirmed hex marked with `brand_placeholder: true`.

## 5. What the renderer builds

`render_view.py` computes every count and chart in Python so there is zero LLM math drift:

- **Stat tiles and stage bar:** active bets, delivering count, overdue (`> 7` days past milestone date on open rows), delivered count, plus a stage segmented bar.
- **Roadmap bars:** horizontal bars on a week grid with a today line, milestone diamonds, and Delivering / Exploring & Committed / Overdue / Delivered & Stopped states.
- **Theme and Role breakdown:** ranked horizontal bars by Theme and a segmented bar by Role (`Builds` / `Influences` / `Runs`).
- **Weekly movement:** grouped bars comparing shipped items vs stage moves across recent weeks, or a `[ ]` empty state when no history is supplied.
- **Narrative and full table:** executive summary, stage moves, shipped outcomes, and a filterable full board table.
- **Themes and print:** light and dark theme toggle, `prefers-reduced-motion` and high-contrast support, and paper-white `@media print` styling.

## 6. Safety, validation, and delivery

- Run the full exclusion screen on `summary`, `stage_moves`, `shipped`, and `rows` before writing `view.json`.
- Never write unapproved stage moves or unreviewed edits into the view.
- `render_view.py` validates `http`/`https` URL schemes, allowed stages, and `YYYY-MM-DD` dates, and escapes all HTML and embedded JSON. Exit code `2` means fix the input JSON; never edit the script to bypass validation.
- Save the output to `config.reports.view` (default `$OBSIDIAN_VAULT/Reports/Portfolio/<YYYY-Www>.html`, resolved from `$OBSIDIAN_VAULT`, never a literal path). Hand Alex the file path; never auto-publish or email it.
