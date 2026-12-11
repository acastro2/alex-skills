# Prod gate for merged PR 2019 in example-org/bt-hub (snapshot, synthetic)

PR 2019 merged as commit 995beee. Dev apply green. A manual test on dev returned SHIP.

## What happened
1. TF run 48813121253 (sha 995beee) waited at environment tf-production.
2. Alex tapped Yes on the approval. The tool returned:
   `No pending deployment requests remain on run 48813121253 (already approved, rejected, or cancelled while waiting for confirmation).`
3. `gh run list --workflow "TF - Builder Hub application" --branch main --limit 3`:
```
48814183775  e2e443b5  waiting      (main HEAD, contains 995beee)
48813121253  995beee   completed    cancelled
48812350329  9af89d4   completed    cancelled
```
4. Run 48813121253 job "Sweep superseded tf-production gates": success.
5. `gh api repos/example-org/bt-hub/actions/runs/48814183775/pending_deployments` → environment tf-production, id 24123557639.

Merged since the last prod apply: PR 2019, PR 2034.
