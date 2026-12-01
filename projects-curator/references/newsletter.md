# Weekly engineering newsletter (`--newsletter`)

Read this guide when running `projects-curator --newsletter`. This mode turns verified team work
into a weekly dispatch for engineers and builders, rendered as both a standalone Ops Console web
artifact and an Outlook-safe email draft.

## 1. End-to-end flow

```mermaid
flowchart LR
  E[Gather evidence & pitches] --> H[Hard gates: rules]
  H --> J[Jev suitability rubric]
  J --> F[Framing advice]
  F --> C[Co-writing loop with Alex]
  C --> R[Review gate & re-screen]
  R --> N1[Render artifact + email]
  N1 --> U[Upload artifact: private]
  U --> A{Alex approves?}
  A -->|edit| C
  A -->|yes| P[Share artifact + re-render email with URL]
  P --> D[Outlook draft --draft or hand over .email.html]
  D --> L[Record issue in curated.json]
```

## 2. Config in `curated.json`

Store all publication and org settings under `config.newsletter` in gitignored `curated.json`.
Never put company names, internal URLs, or channel links inside this skill folder.

| Key | Purpose | Example |
|---|---|---|
| `config.newsletter.name` | Publication title shown in the header and subject | `"Acme Developer Dispatch"` |
| `config.newsletter.audience` | Who reads the dispatch | `"All engineers and builders at Acme"` |
| `config.newsletter.brand` | Ops Console preset or `#RRGGBB` hex; falls back to `config.brand`, then `"ops-orange"` | `"teal"` or `"#0E9488"` |
| `config.newsletter.cadence` | Target publishing rhythm | `"weekly, Friday"` |
| `config.newsletter.artifact_tool` | Tool or command that publishes the web HTML artifact; leave empty for local files only | `"artifact_create"` |
| `config.newsletter.artifact_visibility` | Target visibility after explicit approval (`private` during draft review, `org` or `shared` after yes) | `"org"` |
| `config.newsletter.artifact_tags` | Tags attached to the uploaded artifact | `["newsletter", "engineering"]` |
| `config.newsletter.feedback_url` | Link in the footer for reader feedback and next-week pitches | `"https://chat.acme.test/channels/dev-tools"` |
| `config.reports.newsletter` | Local output directory pattern for issue JSON and HTML files | `"$OBSIDIAN_VAULT/Reports/Newsletter/<YYYY-WNN>"` |

If any required config key is missing before the first issue, ask Alex once and save his answers
to `curated.json`.

## 3. Judging if an item belongs and how to frame it

Every candidate — whether pulled from git, tracker, daily notes, or pitched directly by Alex —
goes through three steps in order.

### Step A: Hard gates (rules, never Jev)

Drop any candidate that fails one of these four rules before calling Jev:

1. **Exclusion screen.** Apply the four exclusion rules from [SKILL.md](../SKILL.md): privileged or
   counsel-touched work, vendor-sensitive naming, scope-claiming, and HR or personnel detail.
2. **No live weaknesses or internal plumbing failures.** Drop open vulnerability counts, unrotated
   secrets, incident post-mortems not cleared for broad sharing, and internal team complaints.
3. **Verified real evidence.** Every item needs a real source read in this run: a merged PR, a
   shipped release, a published doc, or a working demo. Do not pad an issue with unverified chat.
4. **Not already sent.** Check `newsletter.issues` in `curated.json`. Repeat an item only when a
   material new milestone shipped (for example, moving from preview to general availability).

### Step B: Typed `ask_jev` suitability rubric

Run one `ask_jev` call per surviving candidate using the three newsletter questions
(`newsletter_worthy`, `newsletter_slot`, and `needs_reframe`) and apply the decision thresholds
defined in [jev-gates.md](jev-gates.md#newsletter-suitability-questions).

### Step C: Editorial framing rubric

An engineering newsletter is for builders, not status accounting. Give Alex a crisp editorial card
for every candidate — including items he pitches himself:

```
[INCLUDE | UNSURE | DROP] <Working title>
Jev: worthy 0.88 · slot shipped (0.91) · reframe 0.84
Why: <one plain sentence on why engineers care, or what is missing>
How to frame it:
- Lead with what a builder can now do (never a ticket key, internal service rename, or PR title).
- Add one concrete proof point from evidence (time saved, error drop, pilot count).
- Add one try-it link or command; if nothing is tryable yet, move to Coming soon with a real ETA.
Draft rewrite: "<title>" — <1-2 sentence builder-facing summary>
```

For every **DROP** or weak **UNSURE** item, add one concrete line on **what would make it worthy
next week** (for example: "Ship the quickstart doc and a real benchmark from one pilot repo, then
pitch it as Shipped").

## 4. Co-writing loop with Alex

Treat the issue as a short editorial desk session:

1. Present the ranked slate by section: **Spotlight** (1 item max), **Shipped** (2–4 items),
   **Tips & Demos** (1–2 concrete snippets or workflows), **Coming Soon** (1–2 items with real
   ETAs), and **Dropped / Hold for next week**.
2. Ask Alex what to keep, cut, swap, or pitch.
3. Run every new pitch from Alex through Step A, Step B, and Step C. Push back bluntly when a
   pitch reads like internal plumbing or lacks a try-it step.
4. Draft all prose in [Alex's voice](../../alex-voice/SKILL.md): short sentences, plain words,
   active voice, zero hype or buzzwords (never "game-changer", "excited to announce", "seamless",
   or "empower").
5. Repeat until Alex approves the exact text of every item.

## 5. Review gate and dual publishing

Never publish an org-visible artifact or send an email without Alex's explicit yes.

1. **Re-screen every edit.** After Alex finishes editing, re-run the hard gates on every title,
   summary, code snippet, and URL. Every URL must start with `http://` or `https://`.
2. **Save the issue JSON** in `config.reports.newsletter` as `<issue>.json` and render both files
   with [render_newsletter.py](../scripts/render_newsletter.py).
3. **Upload the web artifact privately first** using `config.newsletter.artifact_tool` (when
   configured). Keep visibility `private` while Alex inspects the rendered page.
4. **Get explicit approval** on the final preview (brand, theme, wording, links, visibility).
5. **Share and re-render the email:**
   - Once Alex approves, update artifact visibility to `config.newsletter.artifact_visibility` (or
     publish with that visibility).
   - Re-run `render_newsletter.py` with `--artifact-url <returned-url>` so the email includes the
     top "Read full web edition" bar pointing to the live page.
6. **Create the Outlook draft (never auto-send):**
   - On macOS, pass `--draft` to open a styled outgoing draft in Microsoft Outlook. Sending is
     always Alex's click.
   - Off-Mac (Linux or remote host), omit `--draft`, hand Alex the `.email.html` path, and give
     the exact Mac command to open the draft.
7. **Record the issue in `curated.json`** under `newsletter.issues`:

```json
{
  "issue": "2026-W48",
  "date": "2026-11-27",
  "publication": "Acme Developer Dispatch",
  "artifact_url": "https://hub.acme.test/_a/art_12345",
  "status": "drafted",
  "items": [
    {"slot": "headline", "title": "Spin up a full local sandbox in one command", "sources": ["pr:acme/cli#412"]}
  ]
}
```

## 6. Input schema (`newsletter.json`)

Visual tokens and brand derivation follow the [Ops Console design system](../../ops-console-design/SKILL.md)
v2.3. All counts are computed by `render_newsletter.py`, never hand-typed.

```json
{
  "publication": "Acme Developer Dispatch",
  "issue": "2026-W48",
  "date": "2026-11-27",
  "preview": "One-command local sandboxes and faster CI cache hits.",
  "intro": "Two workflow upgrades shipped this week, plus one preview you can opt into today.",
  "brand": "ops-orange",
  "artifact_url": "https://hub.acme.test/_a/art_12345",
  "feedback_url": "https://chat.acme.test/channels/dev-tools",
  "feedback_label": "Send feedback or pitch next week's issue",
  "headline": {
    "title": "Spin up a full local sandbox in one command",
    "tag": "LOCAL DEV",
    "summary": "Run `acme dev up` to get a seeded database, auth stub, and hot reload in under 90 seconds.",
    "why_it_matters": "Cuts new-service onboarding from 25 minutes of manual setup to one repeatable step.",
    "proof": "25 min -> 90 sec on 12 pilot repos",
    "action_label": "Try the quickstart",
    "action_url": "https://docs.acme.test/local-sandbox"
  },
  "shipped": [
    {
      "title": "Shared remote build cache for Go and Node CI",
      "tag": "CI/CD",
      "summary": "Pull request builds now reuse unchanged layers across runners automatically.",
      "proof": "Median PR build time down 38%",
      "action_label": "See cache metrics",
      "action_url": "https://docs.acme.test/ci-cache"
    }
  ],
  "tips": [
    {
      "title": "Replay a failing CI check locally",
      "summary": "Pass the workflow job name to mirror the exact container image and env flags.",
      "code_label": "Command",
      "code": "acme ci replay --job unit-tests --pr 418",
      "action_label": "CLI reference",
      "action_url": "https://docs.acme.test/ci-replay"
    }
  ],
  "coming_soon": [
    {
      "title": "One-click preview environments on draft PRs",
      "eta": "2026-12-11",
      "summary": "Ephemeral URLs per branch with automatic teardown on merge.",
      "action_label": "Join early access",
      "action_url": "https://docs.acme.test/preview-envs"
    }
  ]
}
```

Required fields: `publication` (or `config.newsletter.name` in `--ledger`), `issue`, `date`
(`YYYY-MM-DD`), and at least one item across `headline`, `shipped`, `tips`, or `coming_soon`.
Optional top-level fields: `preview`, `intro`, `brand`, `artifact_url`, `feedback_url`, and
`feedback_label` (custom footer link text when `feedback_url` is set).
Per-item fields: every item accepts `title` (required), `summary` (required), `action_label`, and
`action_url`, plus `tag`, `why_it_matters`, and `proof` on `headline`; `tag` and `proof` on
`shipped`; `code` and `code_label` (header label above the snippet in both web and email outputs,
default `Command`) on `tips`; and `eta` on `coming_soon`.
Every `artifact_url`, `feedback_url`, and `action_url` must use `http://` or `https://`.

## 7. CLI usage

Render initial preview using defaults from `curated.json`:

```bash
python3 projects-curator/scripts/render_newsletter.py \
  --input 2026-W48.json \
  --ledger projects-curator/curated.json \
  --out-artifact 2026-W48.artifact.html \
  --out-email 2026-W48.email.html
```

Re-render with the published web artifact URL and open an unsent Outlook draft on macOS:

```bash
python3 projects-curator/scripts/render_newsletter.py \
  --input 2026-W48.json \
  --ledger projects-curator/curated.json \
  --brand teal \
  --artifact-url https://hub.acme.test/_a/art_12345 \
  --out-artifact 2026-W48.artifact.html \
  --out-email 2026-W48.email.html \
  --draft
```

Exit codes: `0` on success, `2` on invalid JSON or validation error, `1` if `osascript` fails
while opening the Outlook draft.
