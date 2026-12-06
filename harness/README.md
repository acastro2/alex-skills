# harness

Rules in code, not prose: hooks for Claude Code and a plugin for OpenCode that call one core. Design history: `../docs/specs/harness-evolution.md`. Rules, targets, fail-closed design, and open risks: `../docs/specs/harness-safety.md`.

| Path | Holds |
| --- | --- |
| `src/types.ts` | `HarnessEvent` and `Decision`, the one interface |
| `src/core.ts` | `decide(event)`: runs the policies in order |
| `src/shell/` | shell command parser and the shell and path rules |
| `src/ledger/` | SQLite storage, migrations, journal, rule registry, authority |
| `src/adapters/` | `claude.ts` (command hook entry) and the OpenCode plugin |
| `src/install.ts` | writes both tools' config from `src/manifest.ts` |
| `src/jobs/` | scheduled jobs (`sweep`, `canary`, `correction-miner`, weekly `gate-report`) |
| `src/eval/` | replay, daily report, and autoresearch safety guard (`guard.ts`) |
| `guard-lite.ts` | the destructive rules alone, for when the core fails |

## Verification

Run targeted tests from this folder: `bun test tests/<file>.test.ts`. Run the autoresearch safety guard with `bun src/eval/guard.ts` (reviewed safety relaxations live in `eval-fixtures/reviewed-relaxations.jsonl`).

## User-facing behavior

- **Approvals (`approve_command`):** merges, PR approvals, and deployment approvals show Alex the exact built-in `gh` command verbatim through the host's question tool (`AskUserQuestion` in Claude Code, `question` in OpenCode, or MCP elicitation in other clients). Jev gates (`ci.gate`, `deploy.gate`, `review.gate`) check CI, deploy plans vs PRs, and PR review risk before asking (`p >= 0.80` refuses, `p <= 0.20` passes, middle warns `Jev unsure`), and print a sorted `Why` factor line. Agents may reject a pending deployment directly in shell with `gh api ... pending_deployments` and literal `state=rejected`.
- **Harness apply (`harness_apply`):** applies a reviewed harness change through the host's question tool (or MCP elicitation in other clients), with typed `HARNESS-OK`, the dashboard passkey, and `harness approve <sha8>` as fallbacks.
- **Read-only ledger checks:** read the ledger safely with `sqlite3 -readonly -safe ~/.local/state/harness/ledger.db "<query>"` (both flags required; `-init` and `-unsafe-testing` stay denied).
- **PR bodies (`pr-body`):** `gh pr create` and `gh pr edit --body*` require reading `coding/references/pr-description.md` in the session or passing `--body-file` with structured sections (from disk or a single same-command `cat`/`tee` heredoc).
- **Long waits (`long-wait`):** foreground waits over 60 s are denied with `"Drive, don't wait"`. Run long commands in the background (`background: true`) and check back with one short read.
- **Verification and wrap-ups:** `verify` resolves its default base from `origin/main` (fallback `origin/HEAD`) and honors exact paths declared under `TESTS-CHANGED:`. Read recent shipped work with the read-only `wrapups` MCP tool.
- **Agent roster and messaging (`agents`, `agent_message`):** read-only `agents` lists root sessions with status (`waiting`/`working`/`idle`/`off`), repo, active branch, and data-built summary; `agent_message` sends short scrubbed notes to active peers (direct via `Deliver` when idle, queued for next `prompt`/`tool.after` when busy; 5/sender/h, 3 queued/target, grant phrases refused).
- **Weekly gate report (`gate-report`):** runs Fridays at 18:00 America/Chicago, writes `$HARNESS_STATE_DIR/reports/gate-YYYY-MM-DD.md` with gate stats, 72 h GitHub outcomes, and Alex's `"continue"` nudge rate.
- **Claude spend tracking (`cost-daily`, `cost-weekly`):** prices OpenCode `claude-agent` and Claude Code tokens from `eval-fixtures/prices.json`, alerts once at USD 200/day, and writes weekly Monday reports to `$HARNESS_STATE_DIR/reports/cost-YYYY-MM-DD.md`.
