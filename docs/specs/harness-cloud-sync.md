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

- `GET /v1/ledgers/<ledger>/status` requires a read token and returns streams, journal row count, and live state row count.
- The Worker checks the bearer token against SHA-256 hashes in `SYNC_TOKENS` (JSON object `{ "<sha256>": "<machine_id>" }`) and read hashes in `READ_TOKENS` (JSON array or object keys). Tokens never leave the machine except in the Authorization header. The server uses the token's `machine_id` and ignores a claimed id.
- `validateBatch()` rejects unknown tables, bad hashes, oversized strings, or wrong row shapes. `tokens`, `page_auth`, `processes`, `watches`, `jobs`, and `snapshots` never sync.
- The DO keeps `machine_id` in every key, so two machines never share rows. State rows are stored as JSON in `state_rows` with an `op_seq` guard and a delete tombstone; older ops cannot overwrite newer ones.
- Each machine has its own hash chain per stream. The DO rejects a gap or fork with HTTP `409`, and the client leaves the outbox rows pending for retry.
- Batches contain at most 500 outbox rows or about 900 KB. A push retries on network errors and 5xx without dropping rows. A successful ack deletes outbox rows up to `ack_seq`.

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
```

The `sync` job runs every minute through `harness serve` and skips when no config exists. It runs asynchronously; a failed push records `last_error` and does not block other jobs.

## Retention and limits

Cloudflare SQLite-backed DO storage has a 10 GB limit per object (1 GB on Free). The current plan keeps the hot ledger in one DO and may prune or archive older rows to R2/D1 later as history grows. The DO is named by `ledger_id` (`default` now), so adding a per-year or per-machine ledger later does not change the client protocol.

## Verification

```bash
cd harness && bun test tests/sync.test.ts
wrangler deploy --dry-run
```

Live proof on 2026-12-15: deployed `https://harness-sync.alexandre-castro.workers.dev`, pushed 2 journal rows and 1 state row from a temporary local ledger to ledger `selftest`, read the DO status with a read token (2 journal rows, 1 state row, last_seq 2), and confirmed an invalid token returns HTTP 401.
