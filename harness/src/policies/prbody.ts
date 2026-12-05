// pr-body: a PR body is written only after the writer read the PR description standards in this session.
// 26 of 48 sessions that ran `gh pr create` (2026-11-13 to 12-04) never read them, and the bodies showed it.
import { readFileSync, statSync } from "node:fs"
import { resolve } from "node:path"
import { cdDir } from "../proof/gate.ts"
import { parse } from "../shell/parse.ts"
import { hit, q1, type Env, type Out } from "./util.ts"

export const PR_BODY_MSG =
  "PR body: read ~/.agents/skills/coding/references/pr-description.md in full first, and follow it (template, diagrams, --body-file, render check). Then run this command again."

const BODY_FLAG = /^(?:--body(?:-file)?|-b|-F)(?:=|$)/
const BODY_FILE_FLAG = /^(?:--body-file|-F)(?:=|$)/
const MAX_BODY_BYTES = 65_536
// A body written in the same command with the standard sections counts as read standards. `--draft`, a mermaid fence or the text `voice_check.py` alone do not: they are easy to add without reading (Alex, 2026-12-05).
const WHY_SECTION = /^##\s+Why\b[^\n]*\n+(?!##)\S/im
const PROOF_SECTION = /^##\s+(?:Proof|How\s+(?:it|the\s+safety|this)\s+was\s+(?:proven|tested))\b[^\n]*\n+(?!##)\S/im
const DETAIL_SECTION = /^##\s+(?:What|Proof|Before|The\s+fix|How\s+(?:it|the\s+safety|this)\s+was\s+(?:proven|tested))\b[^\n]*\n+(?!##)\S/im
const NONEMPTY_H2 = /^##\s+\S[^\n]*\n+(?!##)\S/gm
const hasStructuredBody = (text: string) =>
  (WHY_SECTION.test(text) && DETAIL_SECTION.test(text)) ||
  (PROOF_SECTION.test(text) && (text.match(NONEMPTY_H2)?.length ?? 0) >= 3)

function bodyFileArg(c: string[]): string | null {
  for (let i = 1; i < c.length; i++) {
    const a = c[i]!
    if (a === "--body-file" || a === "-F") return c[i + 1] ?? null
    if (a.startsWith("--body-file=")) return a.slice("--body-file=".length)
    if (a.startsWith("-F=")) return a.slice(3)
  }
  return null
}

function readStructuredBodyFile(fileArg: string, dir: string): boolean {
  if (!fileArg || fileArg === "-" || /[$`]/.test(fileArg)) return false
  const home = process.env.HOME ?? ""
  const expanded = fileArg === "~" || fileArg.startsWith("~/") ? home + fileArg.slice(1) : fileArg
  const full = resolve(dir, expanded)
  try {
    const st = statSync(full)
    if (!st.isFile() || st.size === 0 || st.size > MAX_BODY_BYTES) return false
    return hasStructuredBody(readFileSync(full, "utf8"))
  } catch {
    return false
  }
}

// gh pr create always writes a body; gh pr edit only with a body flag. Real commands only: text in a heredoc
// or a quoted string (a doc or a test that mentions `gh pr create`) is not a command.
export function writesPrBody(command: string, cwd?: string): boolean {
  if (!command.includes("gh") || !command.includes("pr")) return false
  const P = parse(command)
  for (const [n, c] of P.commands.entries()) {
    if (c[0] !== "gh") continue
    const pos = c.slice(1).filter((a, i, all) => !a.startsWith("-") && !["-R", "--repo"].includes(all[i - 1] ?? ""))
    if (pos[0] !== "pr") continue
    const hasBodyFile = c.some((a) => BODY_FILE_FLAG.test(a))
    if (hasBodyFile && hasStructuredBody(command)) continue
    if (hasBodyFile && cwd) {
      const f = bodyFileArg(c)
      if (f && readStructuredBodyFile(f, cdDir(P.dirs[n], cwd))) continue
    }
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
  if (!command.includes("gh") || !writesPrBody(command, env.ev.cwd)) return null
  if (!env.ev.session || readStandards(env)) return null
  return hit(env, "pr-body", PR_BODY_MSG)
}
