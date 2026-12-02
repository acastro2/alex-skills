---
name: "ops-console-design"
description: "Alex's Ops Console visual system. Use for ANY visual output: web pages, dashboards, hero headers, slides, Word docs, PDFs, charts, diagrams, spreadsheets, CLI output. Covers brand colors, status colors and motion."
---

# Ops Console design system

Version 2.5 (2026-12-02). Changelog at the end.

## Asking

When you need a decision from Alex, ask through the `question` tool, not prose. One call
carries the whole round. The recommended option goes first, and its description carries the
why. Do not add a "type your own answer" option: the tool adds it. A decision with one
plausible answer is not a question, so decide it and say why. Where this skill defines its
own review or answer format, that format wins. If the host has no question tool, use
`❓ **Q1 - <title>**: ...` and `➡️ <answer and why>` in the same place.

One visual system for everything Alex makes. It decides how things LOOK. Pair it with the skill or tool that decides how the file is BUILT (pptx, docx, pdf, a slides or docs artifact type, artifact-design, dataviz). When they disagree on looks, this skill wins. When they disagree on mechanics, they win.

Ops Console is a mashup of a command-line terminal and an industrial spec sheet: monospace structure, neutral surfaces, one brand signal color, dashed panels with inverted strip headers. It should feel like a well-kept operations tool: dense, calm, precise, never decorated.

## Before you build: settle three things

1. **Brand.** Which signal color? Default is `ops-orange`. If the work is for an employer or product, use that brand (see Brand switching). If Alex names a company that has no preset, ask for the hex or derive from the one he gives. Never guess a company's brand color silently.
2. **Medium.** Web, hero, slides, Word, PDF, or other. Each has a playbook below.
3. **Theme.** Web follows the viewer (build light and dark). Slides default to light; use dark for talks in dim rooms or when asked. Word and PDF are always paper-white.

Say which brand and theme you used in one line when you deliver.

## The five rules

1. **Neutral first.** Almost everything is ink on gray, near-black, or paper. Never tint body text.
2. **One signal.** The brand color marks what is live, active, or next. One signal hue per piece. If everything is signal-colored, nothing is.
3. **Mono for structure, sans for reading.** JetBrains Mono for headings, labels, tables, numbers, code, controls. Inter for any prose longer than a paragraph.
4. **Status is fixed and never alone.** Status colors do not change with the brand and always ship with a symbol and a word.
5. **Flat.** No shadows, gradients, or glass. Depth comes from surface steps and borders.

## Neutral tokens

| Token | Light | Dark | Paper (docs) | Use |
|---|---|---|---|---|
| background | #EAEAE7 | #0D0E0F | #FFFFFF | Page ground, input fill |
| dot | #C9C9C5 | #25272A | none | 1px dot grid, 22px pitch, only on a `.dots` band (hero, cover, empty canvas). Never behind prose, tables or stat tiles: the dots fight the letters |
| surface | #F5F5F2 | #151719 | #FFFFFF | Panels, bars, buttons |
| sunken | #E0E0DC | #090A0B | #F0F0ED | Code, logs, tracks, disabled inputs |
| text | #141414 | #E3E5E8 | #141414 | Body text; fill of strips and primary buttons |
| text-muted | #575757 | #8D939B | #575757 | Labels, hints, secondary text |
| line | #141414 | #454A52 | #141414 | Panel and control borders |
| line-soft | #C4C4BF | #2A2D32 | #C4C4BF | Row rules, gridlines, dividers |

## Brand switching

The brand is six values: for each theme a `signal` (fills and marks), a `signal-ink` (signal-colored text) and an `on-signal` (text on a signal fill). Nothing else changes between brands. Paper uses the light values.

| Brand | Base hex | Light signal / ink / on | Dark signal / ink / on |
|---|---|---|---|
| ops-orange (default, personal) | #DA4800 | #DA4800 / #A22B00 / #111111 | #FF8642 / #FF9960 / #111111 |
| chamberlain | #00539B (placeholder) | #00539B / #00539B / #FFFFFF | #5CA2F0 / #69AFFE / #111111 |
| myq | #00A3E0 (placeholder) | #108FC4 / #0C6C94 / #111111 | #1BABE9 / #32B8F6 / #111111 |
| red | #D92D20 | #D92D20 / #C8140B / #FFFFFF | #F66E5D / #FB8371 / #111111 |
| amber | #C27803 | #BD760A / #8F5702 / #111111 | #D78B2A / #E4983A / #111111 |
| green | #1F9D55 | #199A52 / #05743A / #111111 | #44B86F / #53C57B / #111111 |
| teal | #0E9488 | #0E9488 / #0C7066 / #111111 | #41B3A6 / #50C0B3 / #111111 |
| cyan | #0891B2 | #0891B2 / #056E88 / #111111 | #3BAECF / #4BBADD / #111111 |
| blue | #2563EB | #2563EB / #1C59E0 / #FFFFFF | #6A9BFD / #7FA9FD / #111111 |
| indigo | #4F46E5 | #4F46E5 / #4F46E5 / #FFFFFF | #8792FF / #96A2FE / #111111 |
| violet | #7C3AED | #7C3AED / #7936E9 / #FFFFFF | #A486FD / #AF98FE / #111111 |
| pink | #DB2777 | #DB2777 / #C30265 / #FFFFFF | #F06A99 / #F67FA6 / #111111 |
| graphite | #52525B | #52525B / #52525B / #FFFFFF | #9D9DA7 / #AAAAB4 / #111111 |

**Default primaries.** The hue rows above (red through graphite) are ready-made primaries. When Alex names a color instead of a company ("make it teal"), use that row as is. Red, amber and green sit near status hues; that is allowed, and the status rules below still hold.

The chamberlain and myq base hexes are approximations, not confirmed brand values. If Alex supplies the official hex, use it, re-derive, and tell him the six values.

**To add or change a brand, derive the six values from one hex** (work in OKLCH; keep hue, reduce chroma only to stay in sRGB):

- light signal: the brand hex, darkened until it has at least 3:1 contrast on #EAEAE7.
- light ink: start at light signal (lightness capped at 0.55), darken until at least 4.8:1 on #EAEAE7.
- dark signal: lightness at least 0.70, chroma at most 0.17, lightened until at least 6:1 on #151719.
- dark ink: dark signal plus 0.04 lightness, chroma at most 0.15.
- on-signal: #111111 or #FFFFFF, whichever has more contrast against that theme's signal.

Reference implementation (run it; do not eyeball):

```js
function hex2rgb(h){h=h.replace('#','');return [0,2,4].map(i=>parseInt(h.slice(i,i+2),16)/255)}
function lin(c){return c<=0.04045?c/12.92:Math.pow((c+0.055)/1.055,2.4)}
function gam(x){return x<=0.0031308?12.92*x:1.055*Math.pow(x,1/2.4)-0.055}
function lum(h){var r=hex2rgb(h).map(lin);return 0.2126*r[0]+0.7152*r[1]+0.0722*r[2]}
function contrast(a,b){var x=lum(a),y=lum(b);return (Math.max(x,y)+0.05)/(Math.min(x,y)+0.05)}
function toLch(hex){var r=hex2rgb(hex).map(lin),l=Math.cbrt(0.4122214708*r[0]+0.5363325363*r[1]+0.0514459929*r[2]),m=Math.cbrt(0.2119034982*r[0]+0.6806995451*r[1]+0.1073969566*r[2]),s=Math.cbrt(0.0883024619*r[0]+0.2817188376*r[1]+0.6299787005*r[2]);
 var L=0.2104542553*l+0.793617785*m-0.0040720468*s,a=1.9779984951*l-2.428592205*m+0.4505937099*s,b=0.0259040371*l+0.7827717662*m-0.808675766*s;return [L,Math.hypot(a,b),Math.atan2(b,a)]}
function lchRgb(L,C,h){var a=C*Math.cos(h),b=C*Math.sin(h),l=Math.pow(L+0.3963377774*a+0.2158037573*b,3),m=Math.pow(L-0.1055613458*a-0.0638541728*b,3),s=Math.pow(L-0.0894841775*a-1.291485548*b,3);
 return [4.0767416621*l-3.3077115913*m+0.2309699292*s,-1.2684380046*l+2.6097574011*m-0.3413193965*s,-0.0041960863*l-0.7034186147*m+1.707614701*s]}
function toHex(L,C,h){var r;for(;;){r=lchRgb(L,C,h);if(C<=0||r.every(x=>x>=-0.0005&&x<=1.0005))break;C-=0.004}
 return '#'+r.map(x=>Math.round(gam(Math.max(0,Math.min(1,x)))*255).toString(16).padStart(2,'0')).join('').toUpperCase()}
function derive(brand){
 var p=toLch(brand),L=p[0],C=p[1],h=p[2],LB='#EAEAE7',DB='#151719';
 var l=L;while(l>0.2&&contrast(toHex(l,C,h),LB)<3)l-=0.01; var sigL=toHex(l,C,h);
 var li=Math.min(l,0.55);while(li>0.15&&contrast(toHex(li,C,h),LB)<4.8)li-=0.01; var inkL=toHex(li,C,h);
 var d=Math.max(L,0.7),cd=Math.min(C,0.17);while(d<0.92&&contrast(toHex(d,cd,h),DB)<6)d+=0.01;
 var sigD=toHex(d,cd,h),inkD=toHex(Math.min(0.93,d+0.04),Math.min(cd,0.15),h);
 var on=c=>contrast(c,'#111111')>=contrast(c,'#FFFFFF')?'#111111':'#FFFFFF';
 return {light:{signal:sigL,ink:inkL,on:on(sigL)},dark:{signal:sigD,ink:inkD,on:on(sigD)}};
}
```

The ops-orange preset is hand-tuned; keep its table values instead of re-deriving.

**Where the signal goes:** prompt `>`, heading `##`, the cursor block, LED dots, chart bars, meter fills, toggle-on, the note after `//` in a strip header, links and the in-progress pill (ink), callout bar, cover slide and brand hero fills. **Where it never goes:** body text, panel fills, table text, status meanings.

On an inverted strip or primary button (text-colored fill) use the OTHER theme's signal for the accent so it stays visible: dark signal on a light-theme strip, light signal on a dark-theme strip.

## Status colors (fixed for every brand)

| Level | Light | Dark | Symbol + word | Meaning |
|---|---|---|---|---|
| info | #4A5568 | #9AA4B2 | `ⓘ INFO //` | Neutral notice. Deliberately gray so it never collides with a blue brand |
| ok | #1A7F37 | #3FB950 | `✓ OK //` | Passed, completed, stable |
| warn | #8A5A00 | #D29922 | `▲ WARN //` | Blocked, degraded, needs attention |
| critical | #C62531 | #F85149 | `✕ ERROR //` | Failed, destructive, irreversible |

Paper uses the light values.

- **Alert:** 1px solid border in the status color, fill is 9% of that color over the surface, 3px radius. Content: symbol, uppercase kind, `//`, one plain sentence that says what happened and what to do.
- **Status pill:** pill outline in its own text color. `● In progress` (signal-ink on 16% signal tint), `✓ Completed` (ok), `▲ Blocked` (warn), `✕ Failed` (critical), `ⓘ Note` (info), `○ Open` (text-muted).
- **Danger zone / destructive button:** critical border and text; a danger panel gets a critical strip with white text.
- **Invalid input:** solid critical border, critical message underneath that says how to fix it.
- Status colors are never decoration and never a second accent. Color is never the only signal: always symbol plus word.
- If the brand hue sits close to a status hue (a red, green or amber brand), nothing changes: status still reads through its symbol, word and tint, and the signal is still never used to mean a state other than "in progress / active".

## Type

Families: `"JetBrains Mono", ui-monospace, Menlo, Consolas, monospace` and `"Inter", system-ui, -apple-system, "Segoe UI", sans-serif`. In Office files, embed the fonts when the format allows; otherwise fall back to Consolas (or Menlo, Courier New) and Aptos (or Arial).

| Role | Family | Web | Treatment |
|---|---|---|---|
| display | Mono 500 | 2.8rem, fluid to 1.6rem | -0.03em tracking. Prefix signal `> `, suffix signal block cursor `█` |
| heading | Mono 500 | 1rem | Uppercase, 0.08em tracking. Prefix signal `## ` |
| body | Inter 400 | 1.05rem / 1.75 | Prose. Max 68 characters per line |
| ui | Mono 400 | 0.86rem / 1.65 | Default interface text, table cells, form values |
| label | Mono 500 | 0.7rem | Uppercase, 0.1em tracking. Buttons, strips, field labels, column heads, pills |
| data | Mono 500 | 2rem | Tabular numerals, -0.03em. Stat values, unit in muted smaller text |
| code | Mono 400 | 0.8rem / 1.6 | Code and logs |

Uppercase only for label and heading. Numbers are right-aligned with tabular numerals.

## Shape, borders, spacing, motion

- Two radii: **3px** for containers (panels, inputs, code, alerts) and **pill** for things you press or that report state (buttons, tabs, segments, pills, toggles, meter tracks).
- **Dashed 1px line** = resting container. **Solid 1px** = active or important (focused input, top bar, alert, selected segment). **Dashed 1px line-soft** = row dividers.
- Spacing on a 4px unit: 4, 8, 16, 24, 40. Panel padding 18px, gap between panels 16px, side gutter at least 16px, page max 1120px.
- Motion: purposeful and mechanical. The Motion section has the tokens, the patterns and the limits.

## Components

- **Panel:** surface fill, dashed line border, 3px radius. Optional **strip header** flush on top: text-colored fill, background-colored label text, `Name // note` with the note in signal.
- **Buttons (pills, label type):** primary = inverted with a signal `$ ` prefix, one per view. Secondary = surface with solid line border. Brand = signal fill with on-signal text, for the single most important call to action on marketing-style surfaces. Danger = critical text and border. Disabled = 45% opacity.
- **Tabs:** label links prefixed `~/`; current tab is an inverted pill.
- **Segmented control:** pill group with solid border; selected segment inverted.
- **Stat tile:** panel with label, data value plus muted unit, one muted context line.
- **Input:** background fill, dashed border, mono value, label above. Focus = solid signal border plus soft signal ring.
- **Toggle:** 46x26 pill; on = signal border, tinted track, signal knob.
- **Table:** ui text, muted label heads, dashed soft row rules, no zebra, no outer cell borders.
- **Meter:** 8px pill track in sunken with signal fill; name left, value right.
- **Charts:** the Charts section has the forms, anatomy, marks and states; Chart colors has the palettes.
- **Callout:** 3px signal bar on the left, 10% signal tint, mono text, opens with `NOTE //`.
- **Code block / log:** sunken fill, code type, inside a panel with a strip naming file and language. Comments muted, keywords signal-ink. Logs color only the level word.
- **Eyebrow:** label line above a title, opened by a signal LED dot.

Terminal marks have fixed jobs: `> ` page title, `## ` section, `~/` navigation, `$ ` primary action, `//` name-from-note separator. Never use them as ornament.

## Playbook: web pages and artifacts

Start from this token block and style everything through it.

```css
:root{
  --mono:"JetBrains Mono",ui-monospace,Menlo,Consolas,monospace; --sans:"Inter",system-ui,-apple-system,"Segoe UI",sans-serif;
  /* brand: swap these six */
  --sig-l:#DA4800; --ink-l:#A22B00; --on-l:#111111; --sig-d:#FF8642; --ink-d:#FF9960; --on-d:#111111;
  --bg:light-dark(#EAEAE7,#0D0E0F); --dot:light-dark(#C9C9C5,#25272A); --surface:light-dark(#F5F5F2,#151719); --sunken:light-dark(#E0E0DC,#090A0B);
  --fg:light-dark(#141414,#E3E5E8); --muted:light-dark(#575757,#8D939B); --line:light-dark(#141414,#454A52); --soft:light-dark(#C4C4BF,#2A2D32);
  --signal:light-dark(var(--sig-l),var(--sig-d)); --signal-ink:light-dark(var(--ink-l),var(--ink-d)); --on-signal:light-dark(var(--on-l),var(--on-d));
  --strip-signal:light-dark(var(--sig-d),var(--sig-l));
  --info:light-dark(#4A5568,#9AA4B2); --ok:light-dark(#1A7F37,#3FB950); --warn:light-dark(#8A5A00,#D29922); --crit:light-dark(#C62531,#F85149);
}
body{background-color:var(--bg);color:var(--fg);font:400 .86rem/1.65 var(--mono)}
.dots{background-image:radial-gradient(var(--dot) 1px,transparent 1.6px);background-size:22px 22px}
```

`light-dark()` needs `color-scheme` set (light by default, dark under the dark media query or theme attribute). Layouts: sticky top bar (surface fill, solid line under it) that ends with the theme toggle; dashboards = alert, stat tiles (auto-fit, 165px min), then 1.6:1 two-column panels stacking below 860px; reading pages = 68ch prose column plus optional 250px rail; forms = single column up to 760px in panels with a sticky save bar. Wide tables, code and logs scroll inside their own container.

## Playbook: hero headers

- **Console hero (default):** a panel on a `.dots` band; the rest of the page sits on the plain ground. Eyebrow, display title with `> ` and cursor (max about 18 characters per line), Inter lead in muted text (max 56 characters), one primary plus one secondary button, optional stat row above a dashed rule.
- **Brand-fill hero:** signal fill, on-signal text, no dot grid, 3px radius. Marks (`>`, cursor, LED) in on-signal at about 55% opacity. Primary button = on-signal fill with signal text; secondary = on-signal outline. Use for covers, launches and anywhere the company color should lead. One per page.
- **Compact banner:** eyebrow plus title only, for doc tops, READMEs and section openers.
- Size the hero to its content. Never full-viewport height. No stock imagery; if an image is needed use a panel-framed screenshot or diagram.

## Playbook: slides

Design on a canvas 1080px tall. Type sizes stay the same at every ratio; only the layout reflows.

| Format | Canvas | Notes |
|---|---|---|
| 16:9 | 1920x1080 | Default |
| 4:3 | 1440x1080 | Split layouts stack or narrow to one column |
| 1:1 | 1080x1080 | Social card: eyebrow, title, one line of lead, footer |
| 9:16 | 1080x1920 | Vertical: stack everything, center vertically |

Sizes in canvas px (for point-based tools at 13.33in wide, pt = px x 0.5): cover title 104, slide title 76, lead 40, body bullets 42 (never below 32), panel text 30, pills 22, labels and eyebrow 20 to 24, stat value 104, footer 20. Margins: 96 sides, 88 top.

Every slide: dot-grid ground (skip the grid if the tool cannot tile a background image), title with signal `> `, and a footer strip (surface fill, dashed top rule, label type): deck owner left, deck name in signal-ink center, two-digit page number right.

Templates:
1. **Cover:** brand fill, on-signal text, eyebrow, 104 title with a static cursor, one-line lead. No dot grid.
2. **Section:** text-colored fill, background-colored title prefixed `## ` with the mark in the other theme's signal.
3. **Content:** title plus at most 5 bullets in Inter, each led by a signal-ink `→`.
4. **Split:** bullets left (1.2), a panel with strip header right (1): status list, key-value pairs or a small table.
5. **Data:** up to 3 stat tiles, then one single-series chart filling the rest.
6. **Code:** one code panel, at most 14 lines, 26px minimum.
7. **Quote:** mono 60px quote, muted attribution, dashed rule on the left.
8. **Closing:** same as cover, or a console hero with the next step as the title.

One idea per slide. Alerts and pills on slides follow the status rules (symbol plus word).

By output format:
- **Slides artifact / HTML:** use the web tokens directly; scale type with the canvas.
- **PowerPoint (.pptx), Keynote, Google Slides:** set theme fonts to JetBrains Mono (headings) and Inter (body), embed them. When the format cannot embed fonts, use Consolas and Aptos or Arial. Dashed borders use the tool's dash line style at 1.5 to 2pt. Pills are fully rounded rectangles. Put the six brand values and four status colors in the theme palette so recoloring the deck is a palette swap. The cursor is a static block. Slide transitions and builds follow the Motion section.
- **PDF export:** light theme, static cursor, no hover states.

## Playbook: Word documents

Always paper: white page, #141414 ink, light-theme brand and status values. US Letter with 1in margins unless told otherwise.

| Style | Font | Size | Treatment |
|---|---|---|---|
| Title | Mono 500 | 26pt | Signal `> ` prefix, no cursor |
| Heading 1 | Mono 500 | 11pt | Uppercase, tracked, signal `## ` prefix, 18pt space before |
| Heading 2 | Mono 500 | 10.5pt | Sentence case, no prefix |
| Normal | Inter 400 | 10.5pt | 1.5 line spacing, 8pt after |
| Label / Caption | Mono 500 | 8pt | Uppercase, tracked, muted |
| Table text | Mono 400 | 9pt | Head row: muted label style with a solid 0.75pt rule under it; body rows: dashed soft rules; numbers right-aligned |
| Code | Mono 400 | 8.5pt | #F0F0ED shading, dashed 0.75pt border |

- **Header:** a full-width #141414 band with white label text: `Document name // status` left (status in the dark-theme signal so it shows on black), owner right.
- **Footer:** muted label text: `Owner // classification` left, `Page X of Y` right.
- **First page:** eyebrow (LED dot plus date or team), Title, then a metadata row between dashed rules (Owner, Status, Version).
- **Callout:** left border 2.25pt signal, 9% signal shading, mono 9pt, opens `NOTE //`.
- **Alerts:** 0.75pt border in the status color, 8% shading, symbol plus kind plus `//` plus sentence.
- Links in signal-ink, underlined. No dot grid, no colored headings, no drop caps.
- Define these as real named styles so the document stays editable.

## Playbook: PDFs

Same as Word when it is a document, same as slides when it is a deck. Additionally: light or paper theme only, embed both fonts, static cursor, no dot grid on text pages (it is fine on covers), keep tables and code blocks from splitting across pages, and check that every status color still reads in grayscale because of its symbol and word.

## Playbook: everything else

- **Social / Open Graph card:** 1200x630 or the 1:1 slide. Eyebrow, title, one line, footer strip.
- **Diagrams:** the Diagrams section has the full rules. In short: surface-filled boxes, mono labels, line-colored arrows; only the active path or node uses signal; status nodes use status colors with a symbol.
- **Email:** paper rules, system mono and sans fallbacks, one brand button at most.
- **README / Markdown:** no custom color available, so carry the system through structure: use sentence-case headings, tables for specs, fenced code, and status as symbol plus word.
- **Anything new:** build it from panels, strips, labels and one signal, and it will match.

## Charts

Charts are hand-built SVG drawn from the tokens, with no chart library, so the look holds in any page or artifact. Draw from the container's real width and redraw when it changes (ResizeObserver). Never scale a fixed viewBox: text must stay at its true size.

### Pick the form

Start from what the reader has to do. Sometimes the answer is a number, not a chart.

| The reader needs to | Use | Avoid |
|---|---|---|
| Read one number | Stat tile, with a sparkline when the trend matters | A one-bar chart |
| See a trend over time | Line. Area for a single series | Bars past about 20 points |
| Compare amounts | Bars. Horizontal when names are long or ranked | Donut |
| Compare two or three series side by side | Grouped bars | Two y-axes |
| See how one whole splits | Segmented bar, up to six parts | Pie; donut for close values |
| See a split change over time | Stacked bars | Stacked lines |
| Check one value against limits | Meter. Gauge when it has warn and critical lines | A gauge per table row |
| Find a relationship | Scatter | Two lines on two scales |
| See the spread of values | Histogram, or percentile bands over time | An average line alone |
| See when things were healthy | Status timeline. Uptime strip for many days | A line of ones and zeros |
| Follow steps or flow | Funnel for steps in order. Sankey for many-to-many | Sankey for a simple sequence |
| See size within groups | Treemap | Nested pies |
| See a plan over time | Roadmap bars with a today line | A calendar screenshot |

### Anatomy

Every chart sits in a panel and is built from the same nine parts.

1. **Strip header:** `Name // note`, with the unit on the right. Units never go on tick labels.
2. **Legend:** always present for two or more things. Top left, above the plot. Swatch plus name in text color. A single series has no legend; the header names it.
3. **Gridlines:** solid hairlines in line-soft, three to six, on round numbers.
4. **Baseline:** one solid line in line color at zero. Bars always start from it.
5. **Threshold:** 1.25px dashed line in its status color, labelled at the right end with symbol and value (`▲ warn 250`). The stretch where the series is over the warn line may carry a 10% warn tint.
6. **Marker:** a 1px dotted vertical line in text color with a small uppercase label on a surface chip, for events such as deploys.
7. **Direct label:** only the latest or most important value, in text color, 11px mono 500.
8. **Tooltip:** inverted chip on hover or focus. It adds detail and never holds the only copy of a value.
9. **Table view:** the same numbers in a table, one click away (`details` under the chart).

Dashes carry meaning: a dashed line is a threshold or a plan. Gridlines are never dashed.

### Marks

| Mark | Spec |
|---|---|
| Bar | At most 24px thick. 4px rounded data end, square at the baseline. 2px surface gap between touching bars and stacked segments |
| Line | 2px, round joins. End dot r 4.5 with a 2px surface ring |
| Area | The series hue at 10% opacity under a normal 2px line |
| Band | The series hue at 16% between two bounds |
| Point | r 4.5 with a 2px surface ring. Hover target at least 24px |
| Ribbon (Sankey) | Source color at 40% |
| Track (gauge, ring, meter) | line-soft |
| Axis text | 10px mono, text-muted |
| Big figure | 26px mono 500, in the middle of a donut, gauge or ring |
| Annotation | 9px mono 500, uppercase, tracked, on a surface chip |

- Text never takes the series color. Inside a colored fill it is white or #111 by the fill's lightness: white on blue, violet and pink; #111 on teal and orange.
- Sizes: small 120px tall, standard 210px, tall 240 to 320px. Left margin 24 to 34px for ticks, bottom 22px for labels.
- Numbers: plain ticks under 10,000, compact above (10K, 1.2M), one style per axis. Times as `14:00`, `W48`, `11-28`.
- Label only what fits. A label that does not fit inside a mark moves outside it or goes to the tooltip; never clip it.

### Types

Core:
- **Line:** up to five series in the fixed colors, end dots, names at the line ends when there is room.
- **Area:** one series only. Wash plus line plus end label.
- **Grouped bars:** two or three series per period, 2px apart. A reference series such as a target goes text-muted so the real one stands out in signal.
- **Stacked bars:** fixed colors bottom to top in legend order, only the top segment rounded, total labelled on the latest bar.
- **Horizontal bars:** ranked largest first, one color, name right-aligned on the left, value at the tip, 16px bars on a 30px row.
- **Segmented bar (default for part of a whole):** one 28px bar, parts 2px apart with 4px corners, share printed inside a part when it fits, legend above. Up to six parts.
- **Donut:** only when a ring is asked for. Up to five parts, 20px ring with small gaps, starts at 12 o'clock, total as the big figure in the middle. Never a pie.
- **Scatter:** points in signal, both axes named, at most three series, an optional solid trend line in text-muted.
- **Heatmap:** the four-step brand scale, 2px gaps, sunken for zero, a Less to More scale legend.

Small figures (no axes, no legend):
- **Sparkline:** 1.5px line in text-muted with the last point as a signal dot. In stat tiles and table cells.
- **Meter:** see Components. Use a meter list for several ratios.
- **Gauge:** a half ring for one value with limits. 14px track, value arc in the color of its current state, tick marks at the warn and critical values, big figure, unit, and a status line with symbol and word.
- **Progress ring:** a full ring for one completion share, signal arc from 12 o'clock, percent as the big figure.

Ops (status colors are allowed here because the color means a state):
- **Time series with thresholds:** the anatomy chart. Signal line, warn and critical lines, event markers, tinted breach stretch.
- **Percentile bands:** one hue. Solid 2px median, washed band from p50 to p95, thin text-muted line for p99, names at the right end.
- **Histogram:** touching bars with a 2px gap, a dotted marker for the median.
- **Status timeline:** one row per service, one rounded block per unbroken state in ok, warn or critical, sunken with a soft outline for no data. Legend uses symbol plus word.
- **Uptime strip:** one cell per day in the status color, the percentage at the end of the row. 60 days wide, 30 on phones.

Flow and structure:
- **Funnel:** left-aligned horizontal bars in signal, count at the tip, the share that continues written between steps. Not a tapered shape.
- **Sankey:** two or three columns. Source nodes and ribbons take the fixed colors; outcome nodes are text-colored with their totals.
- **Treemap:** squarified tiles 2px apart, color by group in the fixed colors, name and value inside only when the tile is larger than about 62 by 34px.
- **Roadmap:** 16px bars per row on a week grid. Done = text-muted fill, in progress = signal, blocked = warn outline with a tint and `▲ blocked`, planned = dashed outline with no fill. A 1.5px signal line marks today; a diamond marks a milestone.

### States

Each state keeps the panel at the chart's size so the page does not jump.

- **Empty:** dashed soft frame, `[ ]`, one sentence on how to get data, one primary button.
- **Loading (first load):** the gridlines and baseline with the text spinner and a verb.
- **Error:** a critical alert that says what failed, plus a retry button.
- **Refreshing:** keep the previous chart at 40% opacity with a small `refreshing` chip. Never flash a skeleton over data that was already shown.

### Access and interaction

- `role="img"` and an `aria-label` that states the finding in one sentence, with numbers.
- Every value is reachable without hover: a direct label, the legend, or the table view.
- Tooltips work on hover and keyboard focus and stay inside the chart's bounds.
- Filters sit in one row above all the charts they affect, never inside a chart.
- On narrow screens drop every other axis label, move end labels into the legend, shorten long names with an ellipsis, and halve dense strips. Never shrink text.
- Slides and documents: same rules, no hover, direct labels carry more, and the table view becomes an appendix table.

### Never

Two y-axes. Pie charts, 3D, gradients or shadows on marks. Dashed gridlines. A number on every point. Text in the series color. More than five colors. A darker-is-bigger ramp on unordered categories. A tooltip as the only place a value lives.

## Chart colors

Three jobs, three palettes. The Charts section has the forms and marks; these are the colors.

**Categorical (two or more series).** A fixed set of five, in this order, independent of the brand, so a series keeps its color in every chart and under every brand. Validated for colorblind separation in both themes in this exact order.

| Slot | Hue | Light and paper | Dark |
|---|---|---|---|
| 1 | blue | #0961BB | #1467C2 |
| 2 | teal | #17B6A8 | #00B0A2 |
| 3 | violet | #7347AF | #794DB6 |
| 4 | orange | #EB7C33 | #E4762C |
| 5 | pink | #A43068 | #AB366E |

- Assign in order, never cycle, never reorder. A sixth series folds into "Other" in text-muted.
- Teal, orange and dark pink are under 3:1 against the surface, so a legend plus direct labels or a table view is mandatory, not optional.
- Legend always present for two or more series; direct-label up to four. Text stays in text colors; the mark carries the color.
- 2px surface gap between stacked segments; 2px lines; end markers with a 2px surface ring.
- These five are never used for status, and status colors are never used as series. Status colors appear in a chart only where the color means a state: thresholds, status timelines, uptime strips, gauges and blocked roadmap bars.

**Sequential (magnitude, heatmaps).** One hue: the brand. Four steps at fixed OKLCH lightness, brand hue, chroma capped at 0.15. Light and paper: L 0.70, 0.59, 0.48, 0.37 (low to high). Dark: L 0.44, 0.55, 0.66, 0.77 (low to high). Zero or no-data cells use sunken. Compute with `toHex(L, min(C, 0.15), h)` from the derive code.

**Diverging (above and below a midpoint).** Cool pole = categorical blue, warm pole = categorical orange, midline in line color. Never a hue at the midpoint.

**Single series** keeps using the brand signal.

## Diagrams

For an isometric illustration of a system (stacked layers, agents at work, a hero scene, a scene over a photograph), load the `ops-console-scenes` skill. Use the diagram language below when a reader must trace exact relationships.

- **Nodes** (surface fill, 1.2px solid stroke, mono 12px label, optional 9.5px uppercase kind underneath):
  - Service: rectangle, 3px radius.
  - Data store: rectangle with a 3px bottom edge.
  - External actor or system: pill.
  - Queue or topic: rectangle with an inner vertical rule at each end.
- **Boundary / group:** dashed 1px rectangle, no fill, with an uppercase label tab breaking the top edge. Dashed means boundary, never a thing.
- **Lines:** solid 1.3px = synchronous call; dashed = asynchronous event; small filled arrowhead. Edge labels are 9.5px uppercase on a background-colored chip.
- **Focus path:** the one path being discussed is 2.2px in signal. Everything else stays neutral.
- **Status on a node:** stroke in the status color plus symbol and word inside the node (`▲ degraded`).
- Stroke color: line in light and paper; text-muted (#8D939B) in dark so strokes stay visible.
- Flow left to right, snap to a 22px grid, no crossing lines where avoidable, legend row under the diagram, and a text description for screen readers.

Mermaid (light; for dark swap to #151719 / #E3E5E8 / #8D939B / #0D0E0F):

```
%%{init: {"theme":"base","themeVariables":{"fontFamily":"JetBrains Mono, monospace","fontSize":"13px","primaryColor":"#F5F5F2","primaryTextColor":"#141414","primaryBorderColor":"#141414","lineColor":"#141414","secondaryColor":"#EAEAE7","tertiaryColor":"#EAEAE7","clusterBkg":"transparent","clusterBorder":"#141414","edgeLabelBackground":"#EAEAE7"}}}%%
```

Highlight the focus path with `linkStyle N stroke:<signal>,stroke-width:2.2px`.

## Layers

The system stays flat. Anything that floats above the page gets: surface fill, a SOLID 1px line border, 3px radius, and a 3px ring in the background color around it (`box-shadow: 0 0 0 3px var(--bg)`, a hard ring with no blur, the only permitted box-shadow). Never a blurred shadow.

- **Modal:** dims the page with a scrim (light: text color at 45%; dark: black at 62%). Max 420 to 560px wide. Strip header `Title // kind` with a close mark; body in Inter; actions right-aligned, safe action first, one primary or danger action last. Destructive modals use the danger button, not a red strip.
- **Menu / dropdown / popover:** no scrim. Rows at least 36px tall, mono ui text, shortcut hints in muted label type on the right, highlighted row inverted, dashed soft separators, destructive row in critical.
- **Tooltip:** inverted (text fill, background text), label size, 3px radius, small caret. One line.
- **Toast:** an overlay with the status border and `symbol KIND // sentence`, optional muted action on the right. Bottom corner, one at a time.
- Stacking order: content, sticky bar, menus, modal, toast.

## More components

- **Empty state:** panel with a muted mono glyph `[ ]`, a one-line mono headline, one Inter sentence saying how to fill it, and one primary button.
- **Loading:** label line with the blinking cursor (`Fetching transcript █`), a progress meter when progress is known, and static sunken skeleton bars of varied width. A text spinner and a line-by-line log stream are the loading motions (see Motion). No shimmer, no bouncing dots, no circular spinners.
- **Sidebar navigation:** uppercase muted group labels; items 40px tall with icon, name and optional muted count on the right; the active item has a 3px signal bar on the left, background fill and text color.
- **Breadcrumbs:** path style `~ / registrar / courses / sys-240`, muted with soft slashes, last segment in text color.
- **Pagination:** two-digit numbers, current page an inverted pill, arrows in outlined circles, ellipsis in muted.
- **Checkbox:** 18px square, 3px radius, solid line border; checked = text-colored fill with a background-colored check. **Radio:** 18px circle; selected = signal dot inside.
- **Date picker:** input shows ISO `YYYY-MM-DD` in mono with a calendar icon; the popover is an overlay with a 7-column mono grid, today in a dashed ring, selected day an inverted pill, other-month days faded.
- **File upload:** dashed drop zone on sunken with an upload icon, `Drop a file or browse`, and the limits in muted text; each file is a row with name, size and a status pill.
- **Figure card:** a panel (surface, dashed line, 3px radius) for one drawing: scene, diagram or chart. Label type in the four corners: `Fig n` top left, title top right, a note bottom left, a live readout bottom right in ui type. The `ops-console-scenes` skill ships it as `.fig`.
- **Steps:** numbered circles joined by a dashed line; done = text-colored fill with a check, current = 2px signal ring with the number in signal-ink, upcoming = dashed ring and muted label.

## Logos and co-branding

- Never redraw, recolor, stretch or approximate a company logo. If no logo file was provided, use a text lockup (circle mark with initials in signal plus the name in mono) and say so.
- **Slots:** top bar = full-color logo at the left, 20 to 24px tall. Cover slide and brand hero = reversed (single-color) logo top left. Document header band = reversed logo at the right. Footers carry the name in text, not the logo.
- Clear space of half the logo height on every side; never place a logo directly on the dot grid without a surface behind it.
- A brand's second color may appear only on cover accents. It never replaces a status color and never joins the UI.
- Co-branding personal and employer work: use the employer's signal; the Ops Console structure carries the personal identity. Never show two signal hues.

## Icons

- Set: **Lucide**, outline only, drawn on a 24px grid with `stroke-width: 1.5`, round caps and joins, `stroke: currentColor`, no fill.
- Sizes: 16px inline with labels and in buttons, 20px in navigation, 24px standalone.
- Icons take the color of their text. Only the active navigation item's bar is signal; icons are not signal-colored.
- Status keeps its text symbols (✓ ▲ ✕ ⓘ ● ○); do not swap them for icons.
- Icon-only buttons need an accessible label and a 44px touch target.

## Developer targets

**Tailwind:** point colors at the CSS variables so themes and brands switch at runtime.

```js
theme: { extend: {
  colors: { bg:'var(--bg)', surface:'var(--surface)', sunken:'var(--sunken)', fg:'var(--fg)', muted:'var(--muted)',
    line:'var(--line)', soft:'var(--soft)', signal:'var(--signal)', 'signal-ink':'var(--signal-ink)', 'on-signal':'var(--on-signal)',
    info:'var(--info)', ok:'var(--ok)', warn:'var(--warn)', crit:'var(--crit)' },
  borderRadius: { DEFAULT:'3px', pill:'999px' },
  fontFamily: { mono:['JetBrains Mono','ui-monospace','monospace'], sans:['Inter','system-ui','sans-serif'] },
}}
```

**Marp / Slidev:** build the theme from the slide playbook. Skeleton:

```css
/* @theme ops-console */
section{background:#EAEAE7;color:#141414;font:400 42px/1.35 Inter,sans-serif;padding:88px 96px}
h1{font:500 76px/1.12 "JetBrains Mono",monospace;letter-spacing:-.03em}
h1::before{content:"> ";color:#DA4800}
h2{font:500 24px "JetBrains Mono",monospace;text-transform:uppercase;letter-spacing:.12em}
code,pre,table{font-family:"JetBrains Mono",monospace}
section.cover{background:#DA4800;color:#111111}
```

Swap the two signal hexes for the brand.

**Grafana:** dark theme. Series colors by override in categorical order (dark values). Thresholds use the dark status colors. Stat values stay text-colored unless a threshold fires. Panel titles in sentence case with `// note`.

**Terminal / CLI output:**
- Default text stays the terminal default. Muted = bright black (90). ok = green (32), warn = yellow (33), error = red (31), info = bright black.
- Brand signal as truecolor (`\x1b[38;2;R;G;Bm`, dark-theme signal) for the `>` prompt and `##` section marks only; fall back to bold default when truecolor is unavailable.
- Color only the level word, never the whole line. Pad level words to five characters so messages align: `✓ OK   `, `▲ WARN `, `✕ ERROR`. ASCII fallbacks: `[ok]`, `[warn]`, `[err]`.
- Honor `NO_COLOR` and disable color when output is not a TTY. End with a muted one-line summary (`-- 2 planned, 1 blocked in 0.4s`).

## Playbook: blog and long-form

- **Post header:** eyebrow (date, tag, read time), display title, Inter lead, optional author row.
- **Headings in prose:** h2 = heading style with signal `## `. h3 = mono 500, sentence case, 0.95rem, muted `### ` prefix. No deeper levels.
- **Figures:** image, chart or screenshot inside a panel with a strip header (`fig-02 // what it shows`); caption underneath in muted mono starting `Fig. N.`
- **Pull quote:** 3px signal bar on the left, mono 500 at about 1.15rem. One per post at most.
- **Footnotes:** reference as mono signal-ink `[1]` superscript; notes at the end above a dashed rule in small muted Inter.
- **Post list:** one row per post: ISO date in muted mono, title in text color, tag and read time in muted label, one Inter line of summary; dashed soft rules between rows.
- Prose links are signal-ink and underlined. 68-character measure. Optional contents rail on wide screens. Previous and next links at the end as buttons.

## Playbook: spreadsheets

Always paper. JetBrains Mono 10pt throughout (fallback Consolas). Gridlines off.

- **Title cell:** mono 500 13pt with a signal `> ` prefix in A1; one empty row before the table is not needed.
- **Header row:** #141414 fill, white bold 8pt uppercase tracked text, frozen. Freeze the first column when it holds names.
- **Body rows:** dashed #C4C4BF bottom borders, no banding.
- **Numbers:** right-aligned, explicit formats (`#,##0`, `#,##0.0`, `0.0%`), units in the header not the cell. Negatives in critical red with a minus sign. Show the sign on deltas (`+0.5`).
- **Input cells** (meant to be edited): #F0F0ED fill. Formula cells: no fill.
- **Total row:** solid 0.75pt top border, bold.
- **Status cells:** symbol plus word in the status color with a light tint of it as fill (ok #EEF6F0, warn #F8F2E6, critical #FBECEC), applied by conditional formatting on the word.
- Signal appears only in the title mark, the sheet tab color and single-series charts. Charts follow Chart colors.

## Accessibility floors

Hard minimums for every format.

| Floor | Minimum |
|---|---|
| Smallest text on screen | 11px |
| Smallest text in print | 8pt |
| Smallest text on slides | 20px on the 1080 canvas |
| Form input text on touch devices | 16px |
| Body text contrast | 4.5:1 |
| Marks, borders, large text | 3:1 |
| Touch target | 44 x 44px |
| Pointer target | 24 x 24px |
| Prose line length | 68 characters |

- Focus is always visible: 2px signal outline with a 2px offset (inputs: solid signal border plus ring).
- Color is never the only signal: status has symbol and word, charts have labels and a table view, links in prose are underlined.
- Charts and diagrams carry a text description.
- **More contrast** (`prefers-contrast: more` or a user switch): dashed borders become solid, text-muted becomes text, line-soft becomes line, the dot grid is removed.
- Honor reduced motion and forced-colors mode; never encode meaning in a background fill alone.
- Uppercase is a style, not typed capitals, so screen readers read words normally.

## Motion

On screens, motion is part of the system. Alex likes purposeful motion: build it in by default on web pages, dashboards, heroes and presented slides, not only when asked.

**Every motion has one of four jobs.** If it has none, remove it.

| Job | Meaning | Examples |
|---|---|---|
| Orient | Where did this come from, where did it go | Modal rise, menu from its button, tab pill slide, slide change |
| Confirm | The thing you did worked | Button dip, toggle glide, row flash, toast |
| Live | This is happening right now | LED pulse, marching dashes, cursor blink, spinner |
| Order | Read this first, then this | Type-on title, boot sequence, bullet builds |

**Character:** quick and mechanical, like a terminal and a well-built instrument. It eases out, never bounces, never travels far.

### Tokens

| Duration | Value | Use |
|---|---|---|
| instant | 80ms | Press, hover, tooltip exit |
| fast | 150ms | Toggles, small state changes, all exits |
| base | 220ms | Panels, menus, modals, tab slide, accordion, slide change |
| slow | 360ms | Full view or page change |
| data | 600ms | Charts, meters, count-up |

| Curve | Value | Use |
|---|---|---|
| out | `cubic-bezier(.2,.8,.2,1)` | Anything arriving |
| in | `cubic-bezier(.4,0,1,1)` | Anything leaving |
| move | `cubic-bezier(.6,0,.2,1)` | Anything sliding from one place to another |
| step | `steps(n)` | Text and digits: type-on, count-up, cursor, spinner |

```css
:root{--t-instant:80ms;--t-fast:150ms;--t-base:220ms;--t-slow:360ms;--t-data:600ms;
  --e-out:cubic-bezier(.2,.8,.2,1);--e-in:cubic-bezier(.4,0,1,1);--e-move:cubic-bezier(.6,0,.2,1)}
@keyframes rise{from{opacity:0;transform:translateY(6px)}}
@keyframes fade{from{opacity:0}}
@keyframes wipe{from{clip-path:inset(0 100% 0 0)}to{clip-path:inset(0 0 0 0)}}
@keyframes grow{from{transform:scaleY(0)}}   /* transform-origin: bottom */
@keyframes fillx{from{transform:scaleX(0)}}  /* transform-origin: left */
@keyframes draw{from{stroke-dashoffset:var(--len)}}
@keyframes march{to{stroke-dashoffset:-18}}
@keyframes pulse{50%{opacity:.35}}
@keyframes blink{50%{opacity:0}}
```

### Limits

- Animate `transform` and `opacity` only, plus `stroke-dashoffset` for lines and `clip-path` for the strip wipe. Never animate layout properties except an accordion's grid row.
- Distances are short: 4 to 12px. Scale only between 0.98 and 1. Rotation only for a disclosure arrow (90 degrees).
- Exits use the `in` curve and run about a third faster than the matching entrance.
- Entrance motion runs once. Only the Live job loops.
- Budget per view: one type-on, at most two looping elements in sight (an isometric scene counts as one and keeps its own loop budget, set in `ops-console-scenes`), entrance choreography finished within 500ms (the title's type-on may take up to 700ms), and nothing that blocks a click.
- The page must be complete and readable with no motion at all. Write the resting state first; animations play from it with `animation-fill-mode: both`. Never leave content at opacity 0 waiting for a script.

### Patterns

- **Type-on (signature):** the page or cover title types itself character by character with `step`, cursor solid while typing, then the cursor starts its 1s hard blink. About 30ms per character, capped at 700ms total. Once per page load. Keep the full title in `aria-label` so screen readers get it at once.
- **Boot sequence:** panels arrive in reading order, 60ms apart, at most six staggered (later ones arrive with the sixth). Per panel: the strip header wipes in left to right (180ms), then the body rises 6px and fades in (base, out).
- **Header follow-through:** after the type-on, lead text, buttons and stat row rise in 60ms apart.
- **Count-up:** stat values tick from 0 to the value in 12 steps over 600ms, tabular numerals. Never for values the reader must compare mid-animation.
- **Chart draw:** bars grow from the baseline (data, out, 20ms stagger); lines draw left to right with `stroke-dashoffset` (about 700ms, move, 90ms stagger per series); meters, horizontal bars, timeline blocks and roadmap bars fill from the left; rings, gauges and donut parts sweep clockwise; points, tiles, ribbons, area washes and labels fade in after the lines. Once, when the chart first appears, and not again on resize or refresh.
- **LED pulse:** the dot on a live status pulses on a 2s loop. Only for state that is live right now.
- **Marching dashes:** a dashed stroke whose dash offset moves (0.9s linear loop) marks the focus path in a diagram, an asynchronous edge that is flowing, or a drop zone while a file is over it. Still when idle.
- **Row flash:** when a row's status changes, its background flashes once with a tint of the new status color and fades over 700ms. Pair it with the pill change, and a toast when the change came from elsewhere.
- **Overlays:** scrim fades in (fast). Modal rises 8px and fades in (base, out), exits in fast. Menu scales from 0.98 at its trigger corner (fast in, instant out). Tooltip waits 120ms, then fades in. Toast rises 12px from its corner, auto-dismisses, exits fast.
- **Controls:** buttons dip 1px on press (instant). The selected pill in a segmented control or tab row slides to the new option (base, move). Toggle knob glides (fast, move). Accordion opens by animating its grid row from 0fr to 1fr (base, move) while the arrow turns 90 degrees.
- **Loading:** a braille text spinner at 80ms per frame (`⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏`) next to a verb, then results arriving line by line as a log stream, ending in a muted summary and the cursor. Progress meters fill as real progress arrives.
- **View change:** outgoing content fades out (fast), incoming rises 6px and fades in (base). A full page change may use slow.
- **Scroll:** a section below the fold may play its entrance once when it enters the viewport. Nothing is linked to scroll position.

### By medium

- **Web pages, dashboards, heroes:** all patterns apply. Use CSS for everything except type-on, count-up and the log stream, which need a few lines of script.
- **Slides, presented:** slide change = fade plus 8px rise (base). Bullets build one per click by appearing in place (fast fade), never flying in. Cover title types on. Charts grow when their slide arrives. In PowerPoint, Keynote and Google Slides map these to Fade (0.2s) for slide changes, Appear or Fade for builds, and Wipe from left for bars and strips. Never Morph, Zoom, Spin, Bounce or any 3D transition.
- **Slides and documents, exported (PDF, Word, print):** no motion. Show the finished state: full title, final numbers, static cursor.
- **CLI:** the text spinner and line-by-line output, only on a TTY. Plain line output otherwise.
- **Email, spreadsheets:** none.

### Reduced motion

Under `prefers-reduced-motion: reduce`, or a user switch: no transforms, no type-on, no count-up, no loops. The title, numbers and charts appear in their final state at once; the cursor and LED are static; overlays may keep a 100ms opacity fade. The spinner becomes the static word `working`.

### Never

Bounce, spring, overshoot, elastic, spin, zoom or flip. Parallax, scroll-linked effects, blur or glow sweeps. Shimmer skeletons, bouncing dots, circular spinners. Hover effects that move layout. Auto-playing carousels. Motion that repeats to get attention.

## Theme toggle

Every web page, artifact, dashboard and blog page ships with a light and dark toggle. Add it without being asked. It is not used on slides, documents, PDFs or email.

- **What it is:** one round icon button. Light shows a sun; dark shows a moon. Outline style at 1.5 stroke to match the icon set.
- **Icon motion:** going dark, the sun's rays pull in one after another and the core shrinks away, then the moon draws itself along its outline. Going light runs in reverse: the moon un-draws, the rays extend. No rotation.
- **Page motion:** the new theme spreads across the page as a circle growing from the button (360ms, move curve), using the View Transitions API. Browsers without it switch at once. Reduced motion switches at once.
- **Behavior:** the page follows the system setting until the button is pressed, then remembers the choice in `localStorage`. Pressing back to the system's own setting clears the saved choice, so the page follows the system again. There is no third "auto" state to show.
- **Placement:** with a top bar, it is the last control on the right. With no top bar, add the `fixed` class: top-right corner, 12px from the top and 16px from the side, above all content.
- **Size:** 36px, growing to 44px on touch screens. Surface fill, solid line border.
- **Accessibility:** a real `button` with `aria-pressed` (true = dark) and an `aria-label` that names the action ("Switch to dark theme").
- The toggle sets `data-mode` on the root element. The page needs these four rules so `light-dark()` follows it:

```css
@media (prefers-color-scheme: dark){ :root:not([data-theme="light"]){ color-scheme:dark } }
:root[data-theme="dark"]{ color-scheme:dark }
:root[data-mode="light"]{ color-scheme:light }
:root[data-mode="dark"]{ color-scheme:dark }
```

Markup (repeat the button anywhere; all copies stay in sync):

```html
<button class="theme-btn" type="button" data-theme-toggle aria-pressed="false" aria-label="Switch to dark theme"><svg viewBox="0 0 24 24" aria-hidden="true"><circle class="core" cx="12" cy="12" r="4"/><g class="rays"><line style="--i:0" x1="12" y1="2" x2="12" y2="4"/><line style="--i:1" x1="17.66" y1="6.34" x2="19.07" y2="4.93"/><line style="--i:2" x1="20" y1="12" x2="22" y2="12"/><line style="--i:3" x1="17.66" y1="17.66" x2="19.07" y2="19.07"/><line style="--i:4" x1="12" y1="20" x2="12" y2="22"/><line style="--i:5" x1="4.93" y1="19.07" x2="6.34" y2="17.66"/><line style="--i:6" x1="2" y1="12" x2="4" y2="12"/><line style="--i:7" x1="4.93" y1="4.93" x2="6.34" y2="6.34"/></g><path class="moon" pathLength="1" d="M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z"/></svg></button>
```

Styles:

```css
.theme-btn{display:grid;place-items:center;width:36px;height:36px;padding:0;border-radius:999px;border:1px solid var(--line);background:var(--surface);color:var(--fg);cursor:pointer;flex:none;transition:transform 80ms cubic-bezier(.2,.8,.2,1)}
.theme-btn:active{transform:translateY(1px) scale(.96)}
@media (pointer:coarse){.theme-btn{width:44px;height:44px}}
.theme-btn svg{width:20px;height:20px;fill:none;stroke:currentColor;stroke-width:1.5;stroke-linecap:round;stroke-linejoin:round;overflow:visible}
.theme-btn .core,.theme-btn .rays line{transform-box:view-box;transform-origin:12px 12px;transition:transform 220ms cubic-bezier(.6,0,.2,1),opacity 150ms}
.theme-btn .rays line{transition-delay:calc(var(--i)*18ms + 120ms)}
.theme-btn .core{transition-delay:120ms}
.theme-btn .moon{stroke-dasharray:1;stroke-dashoffset:1;transition:stroke-dashoffset 220ms cubic-bezier(.4,0,1,1)}
.theme-btn[aria-pressed="true"] .core{transform:scale(.4);opacity:0;transition-delay:0ms}
.theme-btn[aria-pressed="true"] .rays line{transform:scale(.45);opacity:0;transition-delay:calc(var(--i)*18ms)}
.theme-btn[aria-pressed="true"] .moon{stroke-dashoffset:0;transition:stroke-dashoffset 360ms cubic-bezier(.6,0,.2,1) 140ms}
.theme-btn.fixed{position:fixed;z-index:80;top:calc(env(safe-area-inset-top,0px) + 12px);right:max(16px,env(safe-area-inset-right,0px))}
::view-transition-old(root),::view-transition-new(root){animation:none;mix-blend-mode:normal}
::view-transition-new(root){animation:theme-reveal 360ms cubic-bezier(.6,0,.2,1)}
@keyframes theme-reveal{from{clip-path:circle(0 at var(--vx,100%) var(--vy,0))}to{clip-path:circle(150vmax at var(--vx,100%) var(--vy,0))}}
@media (prefers-reduced-motion: reduce){.theme-btn *{transition:none!important}::view-transition-new(root){animation:none}}
```

Script (place after the buttons):

```js
(function(){
  var root=document.documentElement, KEY="ops-theme", mq=window.matchMedia("(prefers-color-scheme: dark)");
  var btns=[].slice.call(document.querySelectorAll("[data-theme-toggle]"));
  function sys(){var t=root.getAttribute("data-theme"); return t?t==="dark":mq.matches}
  function isDark(){var m=root.getAttribute("data-mode"); return m?m==="dark":sys()}
  function paint(){var d=isDark(); btns.forEach(function(b){b.setAttribute("aria-pressed",String(d)); b.setAttribute("aria-label",d?"Switch to light theme":"Switch to dark theme"); b.title=b.getAttribute("aria-label");});}
  function set(dark){
    if(dark===sys()){root.removeAttribute("data-mode"); try{localStorage.removeItem(KEY)}catch(e){}}
    else{root.setAttribute("data-mode",dark?"dark":"light"); try{localStorage.setItem(KEY,dark?"dark":"light")}catch(e){}}
    paint();
  }
  try{var saved=localStorage.getItem(KEY); if(saved==="dark"||saved==="light") root.setAttribute("data-mode",saved);}catch(e){}
  paint();
  btns.forEach(function(b){b.addEventListener("click",function(){
    var next=!isDark(), r=b.getBoundingClientRect();
    var still=root.getAttribute("data-motion")==="off"||window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    if(!document.startViewTransition||still){set(next); return;}
    root.style.setProperty("--vx",(r.left+r.width/2)+"px"); root.style.setProperty("--vy",(r.top+r.height/2)+"px");
    document.startViewTransition(function(){set(next)});
  });});
  if(mq.addEventListener) mq.addEventListener("change",paint);
  new MutationObserver(paint).observe(root,{attributes:true,attributeFilter:["data-theme","data-mode"]});
})();
```

## Voice

Tone and word choice come from `../alex-voice/SKILL.md`. This section owns only the interface copy rules.

Write like a careful operator's log: short, literal, low drama. Labels are nouns, buttons are verbs. Numbers carry units (`9.5 h`, `46 / 120`). Errors say what is wrong and how to fix it. Sentence case everywhere; uppercase comes from the label style, not from typing in caps.

## Check before delivering

1. Exactly one signal hue, and it is the brand that was asked for.
2. Body prose is Inter; structure is JetBrains Mono.
3. Every status color has a symbol and a word.
4. No shadows, gradients, or radii other than 3px and pill.
5. Text contrast holds: ink on surface at least 4.5:1, on-signal on signal at least 4.4:1.
6. Web works in light and dark and has the theme toggle; documents are paper; slides state their theme.
7. One primary button, at most one cursor and one type-on per view.
8. You told Alex which brand and theme you used, and flagged it if a brand hex was a placeholder.
9. Charts: the form fits the reader's job, multi-series use the fixed five in order, every chart has a legend or a naming header, a one-sentence description and a table view, gridlines are solid, and no chart has two y-axes.
10. Anything floating has a solid border and the background ring, and no blurred shadow.
11. Nothing is below the accessibility floors: 11px text, 44px touch targets, 4.5:1 body contrast.
12. Logos are real files in their slots, or a text lockup that you called out.
13. On screens, motion is present and every motion has a job; the page is complete with motion off, and nothing bounces, spins or loops without being live.

## Changelog

- **2.5 (2026-12-02):** figure card component; a scene counts as one looping element. `ops-console-scenes` 1.2 now takes its type, lines, status, overlays and timings from this skill.
- **2.4 (2026-12-02):** pointer to the `ops-console-scenes` skill for isometric scenes and photo blending.
- **2.3 (2026-11-30):** chart system: form picker, nine-part anatomy, mark specs, 22 chart types (core, small figures, ops, flow), four states, access rules. Gridlines change from dashed to solid so that dashes can mean threshold or plan.
- **2.2 (2026-11-29):** theme toggle on every web page: sun and moon icon button with draw motion, circular page reveal, system-following behavior, placement rules and the full snippet.
- **2.1 (2026-11-29):** motion system: four jobs, duration and easing tokens, limits, signature patterns (type-on, boot sequence, count-up, chart draw, LED pulse, marching dashes, row flash, overlay and control motion, log-stream loading), rules per medium and reduced motion. Replaces the old "motion is minimal" rule.
- **2.0 (2026-11-29):** default primaries for every hue; chart colors (categorical, sequential, diverging); diagram language and Mermaid theme; layered UI; empty, loading, navigation, selection, date, file and step components; logo slots and co-branding; Lucide icons; Tailwind, Marp, Grafana and CLI targets; blog and spreadsheet playbooks; accessibility floors; label size raised to 0.7rem.
- **1.0 (2026-11-29):** tokens, brand switching, status colors, type, components, playbooks for web, hero headers, slides, Word and PDF.
