# PR 512 in example-org/bt-hub (snapshot, synthetic)

Title: fix(adapters): retry transient 404 after repo create
Author: dev-a
Head: 7c1e9a0 (branch fix/repo-404-retry), base main. mergeStateStatus UNSTABLE, reviewDecision REVIEW_REQUIRED.
Files: libs/bt_adapters/bt_adapters/github_repos.py (+30 -6), libs/bt_adapters/tests/test_repos.py (+40)

## Diff summary
- Adds `_retry_not_found(probe)`: up to 4 tries, sleeps `config.repo_ready_wait_seconds` between tries, returns None after the last try.
- `require_default_branch` and `require_head_sha` call it; they still raise RepoNotFoundError when it returns None.
- Tests cover recovery on try 2 and exhaustion after 4 tries.

## Checks on 7c1e9a0
- ci-ok: success
- tofu test - hub: success
- Lambda zips - hub: FAILURE

## Failing log tail (Lambda zips - hub)
```
##[error]lambda/one-call-tasks.zip differs from a rebuild. Run .sre/tf/hub/lambda/build-one-call-tasks.sh and commit the zip.
##[error]Process completed with exit code 1.
```

## Repo facts
- `.sre/tf/hub/lambda/one-call-tasks.zip` is committed. Its build script packs `libs/bt_adapters/bt_adapters` and the provisioner handlers.
- The CI apply deploys the committed zip to the task Lambdas.
- Alex is admin on bt-* repos and may use `gh pr merge --admin`.
