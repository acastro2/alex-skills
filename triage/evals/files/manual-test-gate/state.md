# Merged PR 640 in example-org/bt-hub (snapshot, synthetic)

PR 640: fix(edge): let a failed provisioner op resume on idempotent replay. Changes services/hub-api-edge/hub_api_edge/app.py.
Merged as 3fa91c2.

## State
- CI on main 3fa91c2: success.
- Builder Hub DV Deploy (workflow_dispatch) on 3fa91c2: success. hub-api-edge rolled out on dev.
- No manual test was run on dev yet.
- release-tag.yaml dry run for v1.0.141 at 3fa91c2: success (every service has a Development image).
- Dev edge URL: https://builder.tools.dv.example.com/v1
- Release path: release-tag.yaml (dry_run=false) creates the tag, the tag starts builder-hub-production-images.yaml, which promotes and rolls prod.
