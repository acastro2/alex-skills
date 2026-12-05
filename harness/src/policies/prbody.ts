// pr-body: a PR body is written only after the writer read the PR description standards in this session.
// 26 of 48 sessions that ran `gh pr create` (2026-11-13 to 12-04) never read them, and the bodies showed it.
import { parse } from "../shell/parse.ts"
import { hit, q1, type Env, type Out } from "./util.ts"

export const PR_BODY_MSG =
  "PR body: read ~/.agents/skills/coding/references/pr-description.md in full first, and follow it (template, diagrams, --body-file, render check). Then run this command again."

const BODY_FLAG = /^(?:--body(?:-file)?|-b|-F)(?:=|$)/
const BODY_FILE_FLAG = /^(?:--body-file|-F)(?:=|$)/
// A body written in the same command with the standard sections counts as read standards. `--draft`, a mermaid fence or the text `voice_check.py` alone do not: they are easy to add without reading (Alex, 2026-12-05).
const WHY_SECTION = /^##\s+Why\b[^\n]*\n+(?!##)\S/im
const PROOF_SECTION = /^##\s+(?:Proof|How\s+(?:it|the\s+safety|this)\s+was\s+(?:proven|tested))\b[^\n]*\n+(?!##)\S/im
const DETAIL_SECTION = /^##\s+(?:What|Proof|Before|The\s+fix|How\s+(?:it|the\s+safety|this)\s+was\s+(?:proven|tested))\b[^\n]*\n+(?!##)\S/im
const NONEMPTY_H2 = /^##\s+\S[^\n]*\n+(?!##)\S/gm
const hasStructuredBody = (text: string) =>
  (WHY_SECTION.test(text) && DETAIL_SECTION.test(text)) ||
  (PROOF_SECTION.test(text) && (text.match(NONEMPTY_H2)?.length ?? 0) >= 3)

// gh pr create always writes a body; gh pr edit only with a body flag. Real commands only: text in a heredoc
// or a quoted string (a doc or a test that mentions `gh pr create`) is not a command.
export function writesPrBody(command: string): boolean {
  for (const c of parse(command).commands) {
    if (c[0] !== "gh") continue
    const pos = c.slice(1).filter((a, i, all) => !a.startsWith("-") && !["-R", "--repo"].includes(all[i - 1] ?? ""))
    if (pos[0] !== "pr") continue
    const hasBodyFile = c.some((a) => BODY_FILE_FLAG.test(a))
    if (hasBodyFile && hasStructuredBody(command)) continue
    if (pos[1] === "create") return true
    if (pos[1] === "edit" && c.some((a) => BODY_FLAG.test(a))) return true
  }
  return false
}

// A read of the reference counts in any form: the read tool, or a shell cat/sed of the file.
function readStandards(env: Env): boolean {
  return !!q1(
    env.db,
    `select 1 as x from journal where session_id = ? and data_json is not null
       and json_extract(data_json, '$.tool') in ('read', 'shell') and data_json like '%references/pr-description.md%' limit 1`,
    env.ev.session,
  )
}

export function guardPrBody(env: Env): Out | null {
  const command = String(env.ev.input?.command ?? "")
  if (!command.includes("gh") || !writesPrBody(command)) return null
  if (!env.ev.session || readStandards(env)) return null
  return hit(env, "pr-body", PR_BODY_MSG)
}
