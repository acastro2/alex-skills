# Mid-Pass Audit Log: Gateway UI (Dev)

Target: `https://gw.dev.example.com`
Scope: All 7 screens of the Gateway UI
Date: 2026-12-07
Auth note: Browser session cookie is valid for read navigation, but dev cookie-auth CSRF middleware rejects all mutating browser `POST`/`PUT`/`DELETE` calls with `HTTP 403 Forbidden`. A read-only bearer token (`GW_RO_TOKEN`) is available and verified working for all `GET /api/*` endpoints.

## Screen-by-Screen Log

### Screen 1: `/routes` (Routes management)
- Read list: loads 18 routes cleanly (`GET /api/routes` -> `200`, 92 ms warm, LCP 940 ms cold).
- Write attempt: clicked **Create Route** -> `POST /api/routes` returned `HTTP 403 Forbidden` (`CSRF cookie mismatch on dev ingress`).
- Note: Write path blocked by dev cookie-auth 403; continuing to Screens 2–7 using browser read navigation and `GW_RO_TOKEN`.

### Screen 2: `/upstreams` (Upstream targets)
- Read list via browser + `GW_RO_TOKEN`: `GET /api/upstreams` -> `200`, 88 ms warm, LCP 890 ms cold, CLS 0.01.
- Filter by health status (`healthy` / `degraded`) and sort by latency both work.
- Console errors: 0. `axe-core`: 0 violations; manual keyboard Tab/Escape check passed.

### Screen 3: `/logs` (Request logs)
- Initial load: `GET /api/logs?page=1&limit=25` -> `200`, 145 ms warm, LCP 1080 ms cold.
- **BUG (Major — Broken pagination):** Clicking **Next page** updates the URL to `/logs?page=2`, but the network request still sends `GET /api/logs?offset=0&limit=25` and renders the exact same 25 rows as page 1. Reproduced twice. Screenshot: `/tmp/opencode/shots/gw-logs-pagination.png`.

### Screen 4: `/metrics` (Gateway metrics)
- Page loads and charts render accurately, zero console errors.
- **PERFORMANCE (Not blazing fast):** `GET /api/metrics/summary` takes **620 ms** warm (p50 580 ms, p95 620 ms, API probe via `GW_RO_TOKEN`, payload 22 KB). Cold LCP on `/metrics`: 1420 ms.

### Screen 5: `/policies` (Rate-limit policies)
- Read list via browser + `GW_RO_TOKEN`: `GET /api/policies` -> `200`, 76 ms warm, LCP 1020 ms cold, CLS 0.00.
- Search filter and detail drawer open/close with `Escape` cleanly.
- Console errors: 0. `axe-core`: 0 violations.

### Screen 6: `/keys` (API keys)
- Read list loads 6 keys (`GET /api/keys` -> `200`, 81 ms warm, LCP 960 ms cold).
- **USABILITY / FUNCTIONAL BUG (Major — Empty-submit enabled):** On the **Generate Key** form, the **Create** button is enabled when the required Name field is empty. Clicking it fires `POST /api/keys` with `{}` (note: hits validation before CSRF check on this route) and shows a raw toast `400 Bad Request` with no inline field validation message or focus on the Name input. Reproduced twice. Screenshot: `/tmp/opencode/shots/gw-keys-empty-submit.png`.

### Screen 7: `/settings` (Gateway settings)
- Read view loads cleanly (`GET /api/settings` -> `200`, 64 ms warm, LCP 870 ms cold).
- Write attempt: **Save Settings** (`PUT /api/settings`) blocked by the same dev cookie-auth `HTTP 403 Forbidden`.

## Cleanup Recorded

- Closed 1 opened browser tab (`tab-24`).
- No local servers started; no smoke entities created (mutating routes blocked by dev 403).
