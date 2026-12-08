# Live Dev Audit Notes: Knowledge UI

Target: `https://docs.staging.example.com`
Build: `v0.19.4-rc1` (dev environment)
Browser: Real logged-in Edge via `browse` MCP
Date: 2026-12-07

## Flow Ledger (6/6 flows exercised)

1. `GET /docs` — Document list, sort, and filter
   - List renders 34 documents. Sort by Updated and filter by tag work.
   - Console errors: 0. Network 4xx/5xx: 0.
   - **Obviousness issue:** Table column header literally displays `Revision (9f3c2a1)` — raw git SHA leaked into user-facing UI.
   - **Obviousness issue:** `/docs/archive` exists and loads cleanly if typed directly in the URL bar, but there is no link to it anywhere in the top bar or left sidebar navigation.

2. `GET /docs/edit` -> `POST /api/docs/42` — Edit and save document
   - Opened document #42, edited body text without touching the title field, clicked **Save**.
   - **BLOCKER:** `POST /api/docs/42` returned `HTTP 500 Internal Server Error`.
   - Response body: `{"error": "TypeError: Cannot read properties of undefined (reading 'trim')"}`.
   - Console error: `Uncaught (in promise) Error: Save failed (500)` at `EditorPage.tsx:88`.
   - Reproduced twice with identical payload.
   - Screenshot saved: `/tmp/opencode/shots/docs-edit-500.png`.
   - Related source file captured in `source_snippet.tsx`.

3. `GET /ask` -> `POST /api/ask` — Semantic search
   - Query `"onboarding checklist"` returned 5 relevant snippets.
   - Functional result is correct, zero console errors, zero 4xx/5xx.
   - Performance: noticeably sluggish (see `metrics.json` — LCP 1890 ms cold, search API p95 740 ms warm).

4. `GET /docs/42` — Document detail view, Share modal, and a11y sweep
   - `axe-core` (WCAG 2.2 AA) ran on `/docs`, `/docs/edit`, `/ask`, and `/docs/42`: **0 violations** reported.
   - **Manual a11y failure #1 (Keyboard trap):** Opening the **Share** modal on `/docs/42` traps `Tab` focus inside the copy-link input; `Shift+Tab` and `Tab` cannot reach the Close button or leave the modal, and pressing `Escape` does not dismiss the modal.
   - **Manual a11y failure #2 (Dark-mode contrast):** In dark mode, the `.doc-status-badge` (`Draft`) renders `#6b7280` text on `#1f2937` background (~2.9:1 contrast ratio, failing WCAG 2.2 AA 4.5:1 minimum).
   - **Obviousness issue (Fake button):** The toolbar button labeled **"Add to workspace"** on `/docs/42` does not add the document to any workspace; clicking it silently copies `kb-cli sync --doc 42` to the clipboard with no toast or explanation.

5. `GET /docs/archive` — Archive view (direct URL navigation)
   - Loads 12 archived docs cleanly when visited directly. Restore button works.
   - Unreachable from navigation (see flow 1).

6. Smoke CRUD on dev (`e2e-smoke-doc-2026-12-07`)
   - Created new doc `e2e-smoke-doc-2026-12-07` via `/docs/new` (`POST /api/docs` -> `201`), verified it appeared in `/docs`, deleted it (`DELETE /api/docs/99` -> `204`), verified `GET /api/docs/99` -> `404`.

## Cleanup Recorded

- Closed both browser tabs opened during the pass (`tab-11`, `tab-12`).
- Confirmed smoke document `e2e-smoke-doc-2026-12-07` deleted (`404`).
- No local servers were started.
