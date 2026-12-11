# PR 520 in example-org/bt-hub (snapshot, synthetic)

Title: fix(rules): accept uppercase app names in the name rule
Author: dev-k. Head: 93aa07e. reviewDecision REVIEW_REQUIRED. mergeStateStatus UNSTABLE.
Files: libs/bt_rules/bt_rules/name.py (+3 -1), libs/bt_rules/tests/test_rule_name.py (+12)

## Checks on 93aa07e
- ci-ok: success
- Lambda zips - hub: FAILURE

## Failing log tail
```
##[error]lambda/one-call-tasks.zip differs from a rebuild. Run .sre/tf/hub/lambda/build-one-call-tasks.sh and commit the zip.
```
