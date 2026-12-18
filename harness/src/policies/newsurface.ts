// tool.before on edit/write: deny creating a brand-new top-level service, app, or IaC surface without an answered question.
import { existsSync, realpathSync } from "node:fs"
import { dirname, join, relative, resolve, sep } from "node:path"
import { mode } from "../ledger/registry.ts"
import { git, hit, q1, type Env, type Out } from "./util.ts"

const RULE = "new-surface"
const SURFACE_RE = /^((?:services|apps|terraform|infra|\.sre\/tf)\/[^/]+)\//

function realResolve(absPath: string): { existingDir: string; resolvedPath: string } | null {
  const tail: string[] = []
  let cur = absPath
  while (!existsSync(cur)) {
    const parent = dirname(cur)
    if (parent === cur) return null
    tail.push(cur.slice(parent.endsWith(sep) ? parent.length : parent.length + 1))
    cur = parent
  }
  let realBase: string
  try {
    realBase = realpathSync(cur)
  } catch {
    realBase = cur
  }
  const existingDir = tail.length ? realBase : dirname(realBase)
  const resolvedPath = tail.length ? join(realBase, ...tail.reverse()) : realBase
  return { existingDir, resolvedPath }
}

export function guardNewSurface(env: Env): Out | null {
  if (mode(env.db, RULE) === "off") return null
  const i = env.ev.input ?? {}
  const rawPath = typeof i.path === "string" ? i.path : typeof i.file_path === "string" ? i.file_path : ""
  if (!rawPath) return null

  const absPath = resolve(env.ev.cwd, rawPath)
  const info = realResolve(absPath)
  if (!info) return null

  const top = git(["rev-parse", "--show-toplevel"], info.existingDir)
  if (!top.ok || !top.out) return null

  let topRoot: string
  try {
    topRoot = realpathSync(top.out)
  } catch {
    topRoot = top.out
  }

  const rel = relative(topRoot, info.resolvedPath).split(sep).join("/")
  if (!rel || rel.startsWith("..") || rel.startsWith("/")) return null

  const m = SURFACE_RE.exec(rel)
  if (!m) return null
  const surface = m[1]!

  const ls = git(["ls-files", "--", surface], topRoot)
  if (!ls.ok || ls.out.trim().length > 0) return null

  const owner =
    env.ev.parentSession ||
    q1<{ p: string | null }>(env.db, "select parent_session_id as p from sessions where id = ?", env.ev.session)?.p ||
    env.ev.session

  const lastPromptSeq =
    q1<{ s: number | null }>(
      env.db,
      "select max(seq) as s from journal where session_id = ? and event = 'prompt'",
      owner,
    )?.s ?? 0

  const answered = q1(
    env.db,
    "select 1 as x from journal where session_id = ? and event = 'question.answered' and seq > ? limit 1",
    owner,
    lastPromptSeq,
  )
  if (answered) return null

  return hit(
    env,
    RULE,
    `Creating a brand-new surface (${surface}) requires asking Alex first. Ask through the question tool before adding a new service, app, or IaC stack.`,
    { surface, path: rel },
  )
}
