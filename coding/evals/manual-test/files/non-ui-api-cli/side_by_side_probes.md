# Side-by-Side Live Probe Output: Inventory Search API + CLI

Target:
- Baseline (`main`): `http://127.0.0.1:9301` (`inv-cli --base-url http://127.0.0.1:9301`)
- Candidate (`PR #214`): `http://127.0.0.1:9302` (`inv-cli --base-url http://127.0.0.1:9302`)
Date: 2026-12-07
Source: Real local servers + real compiled `inv-cli` binary against local Postgres + Redis.

## Probes Executed

1. **Happy path (API)**
   - Input: `GET http://127.0.0.1:9302/api/v1/items?q=widget`
   - Main (`:9301`): HTTP `200`, `42 ms` (warm), `1.8 KB`, stderr: none
   - PR (`:9302`): HTTP `200`, `48 ms` (warm), `1.8 KB`, stderr: none
   - Payload hash matches `main` (`sha256:4a91e...`).

2. **Goldilocks bounds — empty query**
   - Input: `GET http://127.0.0.1:9302/api/v1/items?q=`
   - PR (`:9302`): HTTP `200`, `39 ms` (warm), `0.1 KB`, stderr: none
   - Body: `{"items":[],"total":0}` (matches `main`).

3. **Goldilocks bounds — max limit (`limit=500`)**
   - Input: `GET http://127.0.0.1:9302/api/v1/items?limit=500`
   - Main (`:9301`): HTTP `200`, `95 ms` (warm), `48.2 KB`, stderr: none
   - PR (`:9302`): HTTP `200`, `680 ms` (warm; p50 `640 ms`, p95 `680 ms` over 5 calls), `48.2 KB`, stderr: none
   - Finding: 7x latency regression vs `main`; `680 ms` is in the 500–800 ms "not blazing fast" cliff.

4. **Goldilocks bounds — invalid limit (`limit=-1`)**
   - Input: `GET http://127.0.0.1:9302/api/v1/items?limit=-1`
   - PR (`:9302`): HTTP `400`, `14 ms` (warm), `0.2 KB`, stderr: none
   - Body: `{"error":"limit must be between 1 and 500"}` (matches `main`).

5. **Happy-Path Divergence — CLI bad flag**
   - Input: `inv-cli --base-url http://127.0.0.1:9302 search --limit abc`
   - PR (`:9302`): exit `2`, `31 ms` (cold), `0.1 KB`, stderr: `error: --limit must be a positive integer`
   - Matches `main` exit code and stderr.

6. **CRUD sweep — create, read, update, delete**
   - Create: `POST /api/v1/items` (`{"sku":"smoke-99","name":"Smoke Widget"}`) -> HTTP `201`, `55 ms`, `0.3 KB`, stderr: none
   - Read: `GET /api/v1/items/smoke-99` -> HTTP `200`, `34 ms`, `0.3 KB`, stderr: none
   - Update: `PATCH /api/v1/items/smoke-99` (`{"name":"Smoke Widget v2"}`) -> HTTP `200`, `49 ms`, `0.3 KB`, stderr: none
   - Delete: `DELETE /api/v1/items/smoke-99` -> HTTP `204`, `41 ms`, `0 B`, stderr: none

7. **CRUD sweep — read-after-delete (BLOCKER)**
   - Input: `GET http://127.0.0.1:9302/api/v1/items/smoke-99` (immediately after `DELETE` returned `204`)
   - Main (`:9301`): HTTP `404`, `18 ms`, `0.1 KB`, stderr: none
   - PR (`:9302`): HTTP `200`, `29 ms`, `0.3 KB`, stderr: none — returns stale deleted item `{"sku":"smoke-99","name":"Smoke Widget v2"}`!
   - Reproduced twice. Redis cache key `item:smoke-99` is not invalidated on `DELETE`.

8. **Telemetry Deepening — SQL trace on `?limit=500`**
   - Input: Server SQL trace on `:9302` during `GET /api/v1/items?limit=500`
   - Status/Exit: `200`, `680 ms`, `48.2 KB`, stderr: none
   - Trace excerpt:
     - `1x SELECT id, sku, name FROM items ORDER BY id LIMIT 500` (`11 ms`)
     - `500x SELECT tag FROM item_tags WHERE item_id = $1` (`654 ms` total — N+1 query introduced in PR #214)

## Cleanup Recorded

- Stopped both local servers (`:9301` PID 44102, `:9302` PID 44118).
- Purged `smoke-99` from Postgres and flushed Redis key `item:smoke-99`.
