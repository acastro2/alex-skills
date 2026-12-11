# Jira BUIL-777 (snapshot, synthetic)

Summary: Agent create fails with RepoNotFoundError right after template copy
Reporter: dev-g. Assignee: unassigned. Status: To Do. Priority: Medium.
Description: "createAgent op_9f2 failed in prod. Error: RepoNotFoundError(bt-agent-demo) in require_head_sha, 3 s after create_repo_from_template returned."

## Search results
- BUIL-731 (Done, resolved 2026-12-11): "createAgent fails: RepoNotFoundError in require_default_branch after template create (GitHub eventual consistency)". Fix: PR 2019 added a bounded retry to require_default_branch, require_head_sha and set_visibility. Shipped in v1.0.140 on 2026-12-11.
- BUIL-640 (Done, 2026-10): "Agent repo visibility wrong after create" — different error, visibility PATCH returned 200.

BUIL-777 was filed 2026-12-10, one day before v1.0.140 shipped. Its op_9f2 ran on 2026-12-10.
