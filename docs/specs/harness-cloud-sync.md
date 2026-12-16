# Harness cloud history sync

Updated: 2026-12-15

Every machine keeps its local ledger. A background job pushes append-only journal rows and current state snapshots to one Cloudflare Durable Object. Sync never blocks a harness tool call or decision because the local ledger stays the source of truth.

## Architecture

```mermaid
flowchart LR
  subgraph M[Each machine]
    L[(ledger.db)] -->|triggers copy rows| O[(sync_outbox)]
    J[harness serve sync job<br/>or harness sync] -->|Bearer machine token| W
    O --> J
  end
  W[Worker harness-sync<br/>token hash -> machine_id] --> D[(Durable Object<br/>ledger_id)]
  D --> JN[(journal)]
  D --> ST[(state_rows)]
  R[read token status] --> W
```

- Local code: `harness/src/sync/protocol.ts`, `harness/src/sync/config.ts`, `harness/src/sync/client.ts`, migration `harness/src/ledger/migrations/020_sync.sql`, CLI `harness/src/cli.ts`, job in `harness/src/jobs/jobs.ts`.
- Cloud code: `harness/cloud/src/index.ts`, `harness/cloud/src/ledger-do.ts`, `harness/cloud/src/auth.ts`, `harness/cloud/wrangler.jsonc`.
- Test: `harness/tests/sync.test.ts`.

## Local outbox

- Migration `020_sync.sql` adds `sync_state` and `sync_outbox`.
- A trigger copies every new journal row into `sync_outbox` in the same transaction. `prune` may delete local journal rows after 14 days; the outbox copy stays until the Worker acknowledges it.
- Triggers on `sessions`, `rules`, `requests`, `applies`, `workstreams`, `workstream_steps`, `workers`, `bundles`, and `worktrees` record one pending op per row key. A later change replaces the pending op for that key.
- The migration backfills existing retained rows once. Rows already pruned before the migration cannot be recovered.
- `sync_state` stores `stream_id`, `last_outbox_seq`, `last_success_at`, and `last_error`. The bearer token lives only in `~/.config/harness/sync.json` with mode `0600` or `HARNESS_SYNC_CONFIG`.

## Wire protocol

`POST /v1/ledgers/<ledger>/ingest` with `Authorization: Bearer <machine-token>` takes:

```json
{
  "stream_id": "uuid",
  "journal": [{"outbox_seq": 1, "seq": 1, "row_hash": "...", "prev_hash": "...", "event": "prompt"}],
  "state": [{"outbox_seq": 2, "table": "sessions", "key": "s1", "op": "upsert", "row": {"id": "s1"}}]
}
```

- `GET /v1/ledgers/<ledger>/status` requires a read token and returns streams, journal row count, live state row count, and archive counters.
- `GET /v1/ledgers/<ledger>/history?limit=50&machine_id=&event=&before=` requires a read token and returns recent journal rows newest first (`limit` 1 to 200).
- The Worker checks the bearer token against SHA-256 hashes in `SYNC_TOKENS` (JSON object `{ "<sha256>": "<machine_id>" }`) and read hashes in `READ_TOKENS` (JSON array or object keys). Tokens never leave the machine except in the Authorization header. The server uses the token's `machine_id` and ignores a claimed id.
- `validateBatch()` rejects unknown tables, bad hashes, oversized strings, or wrong row shapes. `tokens`, `page_auth`, `processes`, `watches`, `jobs`, and `snapshots` never sync.
- The DO keeps `machine_id` in every key, so two machines never share rows. State rows are stored as JSON in `state_rows` with an `op_seq` guard and a delete tombstone; older ops cannot overwrite newer ones.
- Each machine has its own hash chain per stream. The DO rejects a gap or fork with HTTP `409`, and the client leaves the outbox rows pending for retry.
- Batches contain at most 500 outbox rows or about 900 KB. A push retries on network errors and 5xx without dropping rows. A successful ack deletes outbox rows up to `ack_seq`.

## Read history

`harness history` reads remote history with a separate read token. It gets the endpoint and ledger from `sync.json`, and reads the token from `HARNESS_READ_TOKEN` or `~/.config/harness/read-token` (`0600`). It supports `--limit N` (1 to 200, default 50), `--machine ID`, `--event NAME`, `--before MS`, and `--json`. Code: `harness/src/sync/history.ts`, Worker route `history`, DO method `history()`.

## R2 journal storage

New journal batches are stored in R2 bucket `harness-sync-archive` as JSONL objects (`journal/<stream_id>/<first_seq>-<last_seq>.jsonl`). The DO stores one `journal_batches` manifest row per batch, the per-machine stream cursor, and current state rows. This keeps DO row writes small (one manifest row + one stream row per batch instead of one row per event), so the Free plan daily 100k row-write limit is not hit by history backfills. R2 has its own free quota (10 GB storage, 1M Class A writes/month, 10M Class B reads/month).

The DO checks chain continuity and validates the batch before writing the object. The object key is deterministic per stream and seq range, so a retry overwrites the same object. A retry of an existing manifest batch returns duplicates. Legacy journal rows already in DO SQLite remain readable; `history()` merges them with R2 batches.

Legacy DO `journal` rows still archive to R2 when they pass `ARCHIVE_MAX_ROWS` (default `500000`), inserting a manifest row before deleting from the DO. `meta.archived_rows`, `meta.last_archive_key`, and `meta.archive_error` are shown by `status`.

## Operations

Deploy the Worker once from `harness/cloud` with `wrangler deploy`. Set secrets with `wrangler secret put SYNC_TOKENS` and `wrangler secret put READ_TOKENS`. Machines never need a Cloudflare login.

Set up one machine:

```bash
printf '%s' "$MACHINE_TOKEN" | harness/bin/harness sync setup --endpoint https://harness-sync.alexandre-castro.workers.dev --machine MacBookPro
```

Run and check:

```bash
harness/bin/harness sync
harness/bin/harness sync status
harness/bin/harness history --limit 20
```

The `sync` job runs every minute through `harness serve` and skips when no config exists. It runs asynchronously; a failed push records `last_error` and does not block other jobs.

## Retention and limits

Free plan limits: DO SQLite 100,000 rows written/day (resets 00:00 UTC), 5M rows read/day, 5 GB stored total. New journal history in R2 avoids the DO row-write cost per event; the DO only writes manifest, stream, and state rows. Keep `ARCHIVE_MAX_ROWS` for legacy DO journal rows. The DO is named by `ledger_id` (`default` now), so adding a per-year or per-machine ledger later does not change the client protocol.

## Verification

```bash
cd harness && bun test tests/sync.test.ts
wrangler deploy --dry-run
```

Live proof on 2026-12-16: deployed `https://harness-sync.alexandre-castro.workers.dev`, backfilled the Mac ledger (54,386 journal rows and 366 state rows in 114 batches), and read remote status showing 54,406 journal rows, 368 state rows, and last_seq 54406. Invalid tokens return HTTP 401.
