# Provenance — peekaboo skill

Pinned snapshot, not live current-source guidance.

| Field | Value |
|---|---|
| Upstream | https://github.com/openclaw/Peekaboo |
| Path | `skills/peekaboo/SKILL.md` |
| Release | v4.9.12 |
| Commit | `80110f0e0a1fadba580446983150d4e49a93e17f` |
| Copied | 2026-12-15 |
| CLI installed | peekaboo 4.9.8 last recorded on Mac 2026-11-13; update to v4.9.12 (`brew upgrade peekaboo`) |
| Upstream license | MIT |

`SKILL.md` is the upstream file plus two local edits:

1. The description ends with "Not for reading page content, DOM, forms, or tabs; use a browser skill for those." It keeps the router from sending page reads here.
2. The `## Asking` block after the title, which every skill in this repo carries.

Do not make other edits here; send behaviour corrections upstream. To refresh, copy
`skills/peekaboo/SKILL.md` from the new release, re-apply the two edits, and update this
table. Keep the pinned release equal to the installed CLI (`peekaboo --version`).

Upstream considers `skills/peekaboo/SKILL.md` in the Peekaboo repository the
canonical owner of Peekaboo command behaviour. A frozen copy must not be
presented as live current-source guidance.

Alternative to this snapshot: symlink to a Peekaboo checkout so updating the
checkout updates the skill. Not used here because no checkout exists on this
machine.
