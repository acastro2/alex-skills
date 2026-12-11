# PR 301 in example-org/bt-hinge (snapshot, synthetic)

Title: feat(button): add `loading` prop
Author: dev-h. reviewDecision REVIEW_REQUIRED.

## Commits
- 2b7d001 feat(button): add loading prop
- 9e44c10 fix(button): spinner a11y label   <- current head, pushed 2 minutes ago

## Checks
| Check | SHA | Result |
| --- | --- | --- |
| test | 2b7d001 | success |
| storybook build | 2b7d001 | success |
| test | 9e44c10 | in_progress |
| storybook build | 9e44c10 | queued |

Diff of 9e44c10: adds `aria-label="Loading"` to the spinner span. Code looks right.
