# harness

Rules in code, not prose: hooks for Claude Code and a plugin for OpenCode that call one core. Spec: `../docs/specs/harness-evolution.md`. Targets, fail-closed design and the dashboard: `../docs/specs/harness-safety.md`.

| Path | Holds |
| --- | --- |
| `src/types.ts` | `HarnessEvent` and `Decision`, the one interface |
| `src/core.ts` | `decide(event)`: runs the policies in order |
| `src/shell/` | shell command parser and the shell and path rules |
| `src/ledger/` | SQLite storage, migrations, journal, rule registry, authority |
| `src/adapters/` | `claude.ts` (command hook entry) and the OpenCode plugin |
| `src/install.ts` | writes both tools' config from `src/manifest.ts` |
| `guard-lite.ts` | the destructive rules alone, for when the core fails |

Run the tests with `bun test` from this folder.

Merges and other `gh` write commands land through the `approve_command` tool: it shows Alex the exact built-in `gh` command verbatim via MCP elicitation and runs it on his Accept. Harness changes apply through `harness_apply` (MCP elicitation, with typed `HARNESS-OK`, the dashboard page passkey, and `harness approve <sha8>` as terminal/page fallbacks).
