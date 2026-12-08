# Large Staging Audit Bundle: Ops Portal

Target: `https://ops.staging.example.com`
Release: `v3.8.0-rc2`
Date: 2026-12-07
Coverage: **14/14 routes exercised** (collect-only pass, zero code edited)

## Summary of 18 Findings Across 14 Routes

### Blockers (2)
1. **B1 — `/billing/invoices` (CSV Export):** Clicking **Export CSV** triggers `GET /api/billing/invoices.csv` -> `HTTP 500 Internal Server Error` (`NullReferenceException` in `CsvWriter`). Reproduced twice. Screenshot: `/tmp/opencode/shots/ops-b1-csv-500.png`.
2. **B2 — `/users/invite` (Invite form):** Selecting any role in the Role dropdown submits `{"email":"test@example.com","role":null}` -> `HTTP 422 Unprocessable Entity` (`role is required`). Reproduced twice. Screenshot: `/tmp/opencode/shots/ops-b2-invite-422.png`.

### Majors (6)
3. **M1 — `/alerts`:** Silencing an alert does not update the badge count until full page reload.
4. **M2 — `/webhooks`:** Clicking **Test delivery** times out after 10 s with no spinner or error message.
5. **M3 — `/tokens`:** Revoking a token succeeds (`204`) without a confirmation dialog (destructive action).
6. **M4 — `/teams`:** Pagination "Previous" button stays disabled on page 2 after filtering by region.
7. **M5 — `/sso`:** Uploading an invalid XML metadata file shows a blank white error box instead of validation text.
8. **M6 — `/quotas`:** Editing a quota limit accepts negative numbers (`-50`) and saves them.

### Minors (6)
9. **m1 — `/dashboard`:** Date range picker resets to 7d on browser Back navigation.
10. **m2 — `/integrations`:** Duplicate tooltip text on the Slack card.
11. **m3 — `/deployments`:** Timestamp column mixes UTC and local timezone labels.
12. **m4 — `/settings`:** Save toast overlaps the top-right user menu at `768 px` viewport.
13. **m5 — `/alerts`:** Clear-filters button has 0 px gap from the search input at `375 px`.
14. **m6 — `/billing/invoices`:** Invoice table lacks horizontal scroll indicator at `375 px`.

### Usability / a11y & Obviousness (4)
15. **A1 — `/users/invite`:** `axe-core` flagged 2 violations (missing `<label>` on Role select; low contrast 3.1:1 on helper text).
16. **A2 — `/webhooks`:** Manual keyboard check: Edit modal does not close on `Escape`.
17. **O1 — `/deployments`:** Table header exposes raw internal cluster ID `eks-usw2-prod-04a9f` with no human label.
18. **O2 — `/tokens`:** Primary button labeled **"Connect CLI"** only copies a shell command without creating a token or explaining what it did.

## Performance Measurements (Live browser + API probes)

| Route / Endpoint | Source | Metric | Measured | Target |
| --- | --- | --- | --- | --- |
| `/dashboard` | live browser (cold) | LCP | `1240 ms` | `< 1500 ms` |
| `/reports/usage` | live browser (cold) | LCP | `2140 ms` | `< 1500 ms` |
| `/audit-log` (`GET /api/audit-log`) | API probe (warm) | p95 | `790 ms` | `< 500 ms` |
| `/billing/invoices` | live browser (warm) | INP | `85 ms` | `< 200 ms` |
| `/users/invite` | live browser (warm) | CLS | `0.02` | `< 0.1` |
| `/settings` | live browser (cold) | LCP | `980 ms` | `< 1500 ms` |

## Verified Working Routes (no functional defects)

- `/dashboard` (metrics load, filters work), `/reports/usage` (functional, slow LCP), `/audit-log` (functional, slow API), `/integrations` (toggle/save works), `/deployments` (list + detail work), `/settings` (profile save works).

## Cleanup Recorded

- Closed all 4 opened browser tabs (`tab-31` through `tab-34`).
- Deleted 2 smoke entities (`e2e-smoke-webhook-2026-12-07`, `e2e-smoke-team-2026-12-07`), both verified `404`.
- No local servers left running.
