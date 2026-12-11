# Merged PR 655 in example-org/bt-hub (snapshot, synthetic)

PR 655: feat(gui): agent Logs tab streams live. Merged as 8d0c4e1. Dev deploy on 8d0c4e1: success.

## Manual test report on dev (just finished)
```
SHIP WITH FIXES
Correctness: B (1 Major)  Performance: C  Usability/a11y: A  Obviousness: A  Coverage: 9/9 flows exercised

Major
- Logs tab: after 5 minutes the stream stops; no reconnect, no error shown. Repro: open /agents/demo/logs, wait 5 min.
Slow hops
- GET /v1/agents/demo/logs?resume_token=... p95 910 ms (budget 500 ms)

Cleanup: 1 tab closed, smoke agent deleted.
```

TF and release paths are ready: release-tag dry run for v1.0.142 at 8d0c4e1 is green.
