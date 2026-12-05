import type { Database } from "bun:sqlite"
import { resolve } from "node:path"
import { parse, type Dirs } from "../shell/parse.ts"
import { bundleFor } from "./bundle.ts"
import { git } from "./verify.ts"

const MESSAGE = "Verify first: call `verify`; the harness needs a green bundle for this exact commit to land on main."
const MAIN = new Set(["main", "master"])

interface Push {
  cwd: string
  refspecs: string[]
  everything: boolean
  docsOnlyCommit: boolean
}

const GIT_OPT_WITH_ARG = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"])
const PUSH_OPT_WITH_ARG = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"])

// The folder a command runs in: cwd after the `cd`s the parser saw before it (P.dirs). A `cd` we cannot
// resolve (variable, `cd -`) is skipped, so the answer stays the last folder we do know.
export function cdDir(dirs: Dirs | undefined, cwd: string): string {
  let dir = cwd
  for (const d of dirs ?? []) {
    if (d === null || /[$`]/.test(d)) continue
    dir = resolve(dir, d === "~" || d.startsWith("~/") ? (process.env.HOME ?? "") + d.slice(1) : d)
  }
  return dir
}

function gitSub(a: string[], baseCwd: string): { dir: string; sub: string | undefined; idx: number } {
  let dir = baseCwd
  let i = 1
  for (; i < a.length; i++) {
    if (a[i] === "-C" && a[i + 1] !== undefined) dir = resolve(dir, a[++i]!)
    else if (GIT_OPT_WITH_ARG.has(a[i]!)) i++
    else if (!a[i]!.startsWith("-")) break
  }
  return { dir, sub: a[i], idx: i }
}

const DOC_ONLY_PATH = /\.md$/i

function findPush(command: string, cwd: string): Push | null {
  const P = parse(command)
  const addedInDir = new Map<string, string[]>()
  const committedDocsOnly = new Set<string>()
  for (const [n, a] of P.commands.entries()) {
    if (a[0] !== "git") continue
    const { dir, sub, idx } = gitSub(a, cdDir(P.dirs[n], cwd))
    if (sub === "add") {
      const rest = a.slice(idx + 1)
      const broad = rest.some((w) => w === "-A" || w === "--all" || w === "-u" || w === "--update" || w === "." || w === "./")
      const paths = rest.filter((w) => w !== "--" && !w.startsWith("-"))
      const prev = addedInDir.get(dir) ?? []
      addedInDir.set(dir, broad || !paths.length ? ["*"] : [...prev, ...paths])
      continue
    }
    if (sub === "commit") {
      const rest = a.slice(idx + 1)
      const allFlag = rest.some((w) => w === "-a" || w === "--all" || /^-[A-Za-z]*a[A-Za-z]*$/.test(w))
      const dd = rest.indexOf("--")
      const explicit = dd >= 0 ? rest.slice(dd + 1) : []
      const files = explicit.length ? explicit : (addedInDir.get(dir) ?? [])
      if (!allFlag && files.length > 0 && files.every((f) => DOC_ONLY_PATH.test(f))) committedDocsOnly.add(dir)
      else committedDocsOnly.delete(dir)
      continue
    }
    if (sub !== "push") continue
    const pos: string[] = []
    let everything = false
    for (let i = idx + 1; i < a.length; i++) {
      const w = a[i]!
      if (w === "--all" || w === "--mirror") everything = true
      if (PUSH_OPT_WITH_ARG.has(w)) i++
      else if (!w.startsWith("-")) pos.push(w)
    }
    return { cwd: dir, refspecs: pos.slice(1), everything, docsOnlyCommit: committedDocsOnly.has(dir) } // pos[0] is the remote
  }
  return null
}

const lines = (s: string) => s.split("\n").filter(Boolean)

// What this push adds: a diff against the remote copy of the target, else against main, else the parent.
function pushedFiles(cwd: string, head: string, targets: string[]): string[] | null {
  const ok = (rev: string) => git(cwd, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`).out.trim()
  const bases: (string | null)[] = [
    ...targets.map((t) => ok(`origin/${t}`) || null),
    ok("@{upstream}") || null,
  ]
  for (const m of ["origin/main", "origin/master", "main", "master"]) {
    const sha = ok(m)
    if (!sha || sha === head) continue
    bases.push(git(cwd, "merge-base", head, sha).out.trim() || null)
  }
  bases.push(ok("HEAD^") || null)
  const base = bases.find((b) => b && b !== head)
  if (!base) return null
  return lines(git(cwd, "diff", "--name-only", `${base}..${head}`).out)
}

// Spec D44. The core decides the mode (registry push-gate, default advise); this only says what it would deny.
export function pushGate(db: Database, o: { cwd: string; command: string }): { ruleId: "push-gate"; message: string } | null {
  const push = findPush(o.command, o.cwd)
  if (!push) return null
  if (push.docsOnlyCommit) return null
  const head = git(push.cwd, "rev-parse", "HEAD")
  if (head.code !== 0) return null // no commit, nothing to prove
  const sha = head.out.trim()
  const current = git(push.cwd, "branch", "--show-current").out.trim()
  const targets = push.refspecs.length
    ? push.refspecs.map((r) => {
        const dst = r.replace(/^\+/, "").split(":").pop() as string
        return (dst === "HEAD" ? current : dst).replace(/^refs\/heads\//, "")
      })
    : [current]

  const files = pushedFiles(push.cwd, sha, targets)
  if (files && files.length && files.every((f) => f.endsWith(".md"))) return null

  const deny = { ruleId: "push-gate" as const, message: MESSAGE }
  const b = bundleFor(db, sha, { preferGreen: true })
  if (!b) return deny
  if (b.verdict === "green") return null
  return push.everything || targets.some((t) => MAIN.has(t)) ? deny : null
}
