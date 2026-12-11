# PR 9 in example-org/bt-tfm-library (snapshot, synthetic)

Title: docs: add example for app-storage lifecycle rules
Author: dev-l. Head: 5d2e8f0. reviewDecision REVIEW_REQUIRED. mergeStateStatus BLOCKED.
Files: examples/storage-lifecycle/README.md (+40), examples/storage-lifecycle/main.tf (+25)

## Checks on 5d2e8f0
- tofu: success
- bt-guard / bt-guard: FAILURE

## bt-guard log tail
```
##[error][deploy-caller] no job calls an app-deploy-* workflow of ci-reusable-workflows at @app-v1.
##[error]bt-guard found 1 failing check.
```
