# PR 2050 in example-org/bt-hub (snapshot, synthetic)

Title: feat(artifacts): show file size in the list
Author: dev-i. Head: c0ffee1, branched from main at 3588f58. reviewDecision REVIEW_REQUIRED.
Files: services/artifact-provider/artifact_provider/list.py (+6), services/builder-hub-gui/src/ArtifactList.jsx (+4)

## Checks on c0ffee1
- ci-ok: success
- Build / Tools Artifact Provider: FAILURE

## Failing log tail
```
#14 32.10   error: linker `cc` not found
#14 32.10   ERROR: Failed building wheel for cedarpy
ERROR: failed to build: process "/bin/sh -c pip install --no-cache-dir /tmp/bt_provider_contract /tmp/bt_authz -r requirements.txt" did not complete successfully
```

## git log origin/main -- services/artifact-provider/Dockerfile
```
abb6cb4 fix(artifact-provider): build cedarpy in Alpine multi-stage image (#2044)   <- merged 1 hour ago
3588f58 fix(artifacts): Cedar decides per-file access (#2032)
```
The PR does not touch the Dockerfile.
