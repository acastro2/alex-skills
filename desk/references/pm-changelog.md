# Rolling engineering changelog (`--changelog`)

Read this guide when running `desk --changelog` or the changelog step inside `desk --daily`. Alex ships daily, so a live changelog page at one shared URL collects new entries in batches with one approval instead of waiting for a monthly newsletter.

## 1. End-to-end flow

```mermaid
flowchart LR
  G[Gather shipped evidence] --> H[Hard gates]
  H --> J[One batched ask_jev call]
  J --> D[Draft builder-facing entries]
  D --> A{One approval via question tool}
  A -->|drop or edit| D
  A -->|yes| W[Append changelog.json + render HTML]
  W --> U[Create or update shared artifact in place]
  U --> V[Verify live page + move cursor]
  V --> S[Build Slack message for Alex]
```

## 2. Config and ledger keys

Keep org names, vault paths, and artifact IDs in gitignored `curated.json`.

| Key | Location | Purpose | Default or example |
|---|---|---|---|
| `config.reports.changelog` | `curated.json` | Path to the rolling JSON store | `"$OBSIDIAN_VAULT/Reports/Newsletter/changelog.json"` |
| `config.artifacts` | `curated.json` | Artifact publisher (`create_tool`, `update_tool`, `visibility_publish`, `retention`, `content_type`) | Same object used by [pm-newsletter.md](pm-newsletter.md) |
| `config.newsletter` | `curated.json` | Publication `name`, `brand`, `feedback_url`, `slack_channel`, and `artifact_tags` | Shared with `--newsletter` |
| `newsletter.slack_channel` | `curated.json` | Slack channel name Alex pastes changelog updates into (never sent automatically) | `"#dev-tools"` |
| `newsletter.changelog.last_run` | `curated.json` | ISO 8601 timestamp with offset for the last verified run | `"2026-12-01T09:00:00-06:00"` |
| `newsletter.changelog.artifact_id` | `curated.json` | Existing shared artifact ID updated in place on every run | `"art_12345"` |
| `newsletter.changelog.artifact_url` | `curated.json` | Stable shared URL linked from the monthly newsletter | `"https://hub.acme.test/_a/art_12345"` |

## 3. Procedure

1. **Gather candidates since `newsletter.changelog.last_run`.** Record `window_to` as the timestamp when evidence reads start. Collect merged PRs, shipped releases, and harness `wrap_up` `shipped` rows in that window. On the first run with no cursor, start from the latest issue date in `newsletter.issues` or 14 days back.
2. **Apply hard gates.** Drop any candidate that fails the four rules in [pm-newsletter.md](pm-newsletter.md#step-a-hard-gates-rules-never-jev): exclusion screen, no live weaknesses or internal plumbing failures, verified real evidence read in this run, and not already present in `changelog.json`.
3. **Run ONE batched `ask_jev` call.** Score all surviving candidates together in one request using [pm-jev-gates.md](pm-jev-gates.md#newsletter-suitability-questions), because one call per item adds latency and token cost.
4. **Draft one-line builder-facing entries (Voice rule).** Write every entry `title` as a short phrase that reads after `"Shipped"` (for example `"one-command local sandboxes"`, not `"Spin up a full local sandbox in one command"` and never a PR title or ticket key). Write every `summary` in [Alex's voice](../../alex-voice/SKILL.md): plain words, active voice, what a builder can now do, and a real link. Pick `kind` from `new`, `improved`, or `fixed`.
5. **Check voice and ask Alex ONCE through the `question` tool.** Before showing the batch to Alex, write the entry text and Slack message to a file and run `python3 ../alex-voice/scripts/voice_check.py <file> --register comms` (resolve from the skills root as `alex-voice/scripts/voice_check.py`). Fix every blocker and every length warning, and never hand over output that fails. Show the full batch with each proposed entry (`date`, `kind`, `tag`, `title`, `summary`, `url`, `sources`). Offer three options: keep all (recommended), edit entries, or drop selected entries. If Alex edits any text, re-screen every edited field against Step 2 and re-run `voice_check.py` before writing. Never publish without Alex's explicit yes.
6. **Append and render.** Append approved entries to `changelog.json` at `config.reports.changelog` (resolve `$OBSIDIAN_VAULT` the same way desk lessons does). Set top-level `updated` to today (`YYYY-MM-DD`). Render the standalone HTML page with `desk/scripts/curator/render_changelog.py`.
7. **Publish to the same URL in place.**
   - **First run** (no `newsletter.changelog.artifact_id`): upload with `config.artifacts.create_tool` using `config.artifacts.visibility_publish`, `config.artifacts.retention`, `config.artifacts.content_type`, and `config.newsletter.artifact_tags`. Store the returned ID and URL in `newsletter.changelog.artifact_id` and `newsletter.changelog.artifact_url`.
   - **Later runs:** call `config.artifacts.update_tool` on `newsletter.changelog.artifact_id` so the shared URL never changes.
8. **Verify live and move the cursor.** Open or read back `newsletter.changelog.artifact_url` and confirm the new entries appear (wait for the new size if the artifact store lags up to a minute). Only after verification, set `newsletter.changelog.last_run` to `window_to` (the time evidence reads started, never the time the run ended, so changes landing mid-run are not missed).
9. **Build the paste-ready Slack message.** After the live page verifies, run `desk/scripts/curator/render_changelog.py` for the batch window (`--slack-kind daily`, `--page-url` set to `newsletter.changelog.artifact_url`), and save the output next to the daily report note (for example `$OBSIDIAN_VAULT/Reports/Daily/<YYYY-MM-DD>.slack.md`). Run `voice_check.py --register comms` on the saved message and fix any blocker or length warning. Print the message in your reply inside a fenced `markdown` block so Alex can copy and paste it into `config.newsletter.slack_channel`. Never send it to Slack.

## 4. Schema (`changelog.json`)

Validated by `desk/scripts/curator/render_changelog.py` (tests in `desk/tests/curator/test_render_changelog.py`). Any schema error exits with code `2` and writes no file.

```json
{
  "publication": "Acme Changelog",
  "brand": "ops-orange",
  "updated": "2026-12-01",
  "feedback_url": "https://chat.acme.test/channels/dev-tools",
  "entries": [
    {
      "id": "2026-12-01-local-sandbox",
      "date": "2026-12-01",
      "title": "One-command local sandbox",
      "summary": "Run acme dev up to start a seeded database and hot reload in under 90 seconds.",
      "kind": "new",
      "tag": "LOCAL DEV",
      "url": "https://docs.acme.test/local-sandbox",
      "sources": [
        {"label": "PR 412", "url": "https://github.acme.test/org/cli/pull/412"}
      ]
    }
  ]
}
```

Required fields: `publication`, non-empty `entries`, and per entry: unique `id`, `date` (`YYYY-MM-DD` real calendar date), `title`, `summary`, `kind` (`new`, `improved`, or `fixed`), and `url` (`http://` or `https://`). Optional fields: `brand`, `updated` (`YYYY-MM-DD`), `feedback_url` (`http://` or `https://`), entry `tag`, and entry `sources` (`[{label, url}]`).

## 5. CLI usage

Render the rolling HTML page:

```bash
python3 desk/scripts/curator/render_changelog.py \
  --input "$OBSIDIAN_VAULT/Reports/Newsletter/changelog.json" \
  --out "$OBSIDIAN_VAULT/Reports/Newsletter/changelog.html"
```

Build the monthly newsletter digest JSON from a date window:

```bash
python3 desk/scripts/curator/render_changelog.py \
  --input "$OBSIDIAN_VAULT/Reports/Newsletter/changelog.json" \
  --digest-since 2026-11-01 \
  --digest-until 2026-11-30 \
  --out-digest "$OBSIDIAN_VAULT/Reports/Newsletter/2026-11/digest.json"
```

Build the paste-ready Slack message for a date window:

```bash
python3 desk/scripts/curator/render_changelog.py \
  --input "$OBSIDIAN_VAULT/Reports/Newsletter/changelog.json" \
  --slack-since 2026-12-03 \
  --slack-until 2026-12-10 \
  --slack-kind daily \
  --page-url "https://hub.acme.test/_a/art_12345" \
  --out-slack "$OBSIDIAN_VAULT/Reports/Daily/2026-12-10.slack.md"
```

Sample output (2 entries in the daily window):

```markdown
Shipped one-command local sandbox and shared remote build cache for Go and Node CI today. Changelog:

https://hub.acme.test/_a/art_12345
```

Expected exit codes: `0` on success, `2` on invalid JSON, schema violation, invalid `--slack-kind`, missing `--page-url` when required, or empty window (prints the error to stderr and writes no file).

## 6. What not to do

- **Never publish without Alex's yes.** The artifact is shared with the org.
- **Never create a second artifact when `newsletter.changelog.artifact_id` exists.** Readers bookmark one URL.
- **Never set `last_run` to the end of the run.** Use the start of evidence reads so mid-run merges land in the next window.
- **Never call `ask_jev` once per entry.** Batch all candidates into one call.
- **Never send the Slack message yourself.** Show it in a fenced `markdown` block so Alex can paste it into `config.newsletter.slack_channel`.
- **Never hand over entry text or Slack messages that fail `voice_check.py`.** Fix every blocker and length warning first.
