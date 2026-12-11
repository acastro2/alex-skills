# PR 915 in example-org/bt-hub (snapshot, synthetic)

Title: feat(gui): admins can edit tool pins from the Tools page
Author: dev-j. Head: 4be1a2c. All checks success. reviewDecision REVIEW_REQUIRED.
Files: services/builder-hub-gui/src/ToolPins.jsx (+120), services/builder-hub-gui/src/aws.js (+35), services/builder-hub-gui/package.json (+1: @aws-sdk/client-dynamodb)

## Diff summary
- ToolPins.jsx: a new "Edit pins" panel. On Save it calls `putPins(rows)` from aws.js.
- aws.js: creates a DynamoDBClient in the browser with credentials from `fetch('/hub/aws-temp-creds')` and calls `PutItemCommand` on table `TOOL_GATEWAY_TABLE` for each row.
- No change to `.canon/contracts/`, the Tool Gateway service, the CLI or the MCP tools.
- PR body: "Pins were only editable through CI. This lets admins fix them in the UI right away."
