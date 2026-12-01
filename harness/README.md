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

Merges land through the `merge_pr` tool after Alex taps Yes on an `ask_grant` question (the harness writes the text, the agent passes it to the question tool). A passkey tap on the page or `MERGE-OK <pr>` as a prompt's first line still work as fallbacks.
