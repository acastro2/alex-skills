import type { Database } from "bun:sqlite"
import { resolve } from "node:path"
import { parse, type Dirs } from "../shell/parse.ts"
import { bundleFor } from "./bundle.ts"
import { git } from "./verify.ts"

const MESSAGE = "Verify first: call `verify`; the harness needs a green bundle for this exact commit to land on main."
const MAIN = new Set(["main", "master"])

interface Push {
  index: number
  cwd: string
  refspecs: string[]
  everything: boolean
}

const GIT_OPT_WITH_ARG = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--exec-path"])
const PUSH_OPT_WITH_ARG = new Set(["--repo", "--receive-pack", "--exec", "-o", "--push-option"])
const COMMIT_OPT_WITH_ARG = new Set(["-m", "--message", "-F", "--file", "-C", "--reuse-message", "-c", "--reedit-message", "--fixup", "--squash", "-t", "--template", "--author", "--date", "-S", "--gpg-sign", "-u", "--untracked-files", "--cleanup", "--trailer"])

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

function gitSubcmd(a: string[], baseDir: string): { dir: string; sub: string; idx: number } | null {
  if (a[0] !== "git") return null
  let dir = baseDir
  let i = 1
  for (; i < a.length; i++) {
    if (a[i] === "-C" && a[i + 1] !== undefined) dir = resolve(dir, a[++i])
    else if (GIT_OPT_WITH_ARG.has(a[i])) i++
    else if (!a[i].startsWith("-")) break
  }
  return a[i] ? { dir, sub: a[i], idx: i } : null
}

const isDocPath = (p: string) => p.endsWith(".md") || p === ".canon" || p.startsWith(".canon/")

// True when a `git commit` command in `dir` only commits doc/spec files (`.md` or `.canon`) staged earlier in the same command line.
export function isChainedDocCommit(P: ReturnType<typeof parse>, commitIdx: number, dir: string, cwd: string): boolean {
  const c = P.commands[commitIdx]
  const g = c ? gitSubcmd(c, cdDir(P.dirs[commitIdx], cwd)) : null
  if (!g || g.sub !== "commit" || g.dir !== dir) return false

  // Extract explicit commit pathspecs and check for -a/--all.
  let allFlag = false
  const commitPaths: string[] = []
  let afterDD = false
  for (let i = g.idx + 1; i < c.length; i++) {
    const w = c[i]
    if (!afterDD && w === "--") {
      afterDD = true
      continue
    }
    if (!afterDD && w.startsWith("-")) {
      if (w === "-a" || w === "--all" || /^-[a-zA-Z]*a[a-zA-Z]*$/.test(w)) allFlag = true
      if (COMMIT_OPT_WITH_ARG.has(w)) i++
      continue
    }
    commitPaths.push(w)
  }
  if (commitPaths.length) return commitPaths.every(isDocPath)
  if (allFlag) return false

  // Otherwise inspect every `git add` in the same dir before this commit.
  const added: string[] = []
  for (let n = 0; n < commitIdx; n++) {
    const ag = gitSubcmd(P.commands[n], cdDir(P.dirs[n], cwd))
    if (!ag || ag.dir !== dir || ag.sub !== "add") continue
    const args = P.commands[n]
    let addDD = false
    for (let i = ag.idx + 1; i < args.length; i++) {
      const w = args[i]
      if (!addDD && w === "--") {
        addDD = true
        continue
      }
      if (!addDD && w.startsWith("-")) {
        if (w === "-A" || w === "--all" || w === "-u" || w === "--update") return false
        continue
      }
      added.push(w)
    }
  }
  return added.length > 0 && added.every(isDocPath)
}

function hasDraftPrCreate(P: ReturnType<typeof parse>): boolean {
  return P.commands.some((c) => {
    if (c[0] !== "gh" || !c.includes("--draft")) return false
    const pos = c.slice(1).filter((a, i, all) => !a.startsWith("-") && !["-R", "--repo"].includes(all[i - 1] ?? ""))
    return pos[0] === "pr" && pos[1] === "create"
  })
}

function findPush(P: ReturnType<typeof parse>, cwd: string): Push | null {
  for (const [n, a] of P.commands.entries()) {
    const g = gitSubcmd(a, cdDir(P.dirs[n], cwd))
    if (!g || g.sub !== "push") continue
    const pos: string[] = []
    let everything = false
    for (let i = g.idx + 1; i < a.length; i++) {
      const w = a[i]
      if (w === "--all" || w === "--mirror") everything = true
      if (PUSH_OPT_WITH_ARG.has(w)) i++
      else if (!w.startsWith("-")) pos.push(w)
    }
    return { index: n, cwd: g.dir, refspecs: pos.slice(1), everything } // pos[0] is the remote
  }
  return null
}

const lines = (s: string) => s.split("\n").filter(Boolean)

// What this push adds: a diff against the remote copy of the target, else against main, else the parent.
function pushedFiles(cwd: string, head: string, targets: string[]): string[] | null {
  const ok = (rev: string) => git(cwd, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`).out.trim()
  let base = ""
  for (const t of targets) {
    if (!t) continue
    const sha = ok(`origin/${t}`)
    if (sha && sha !== head) {
      base = sha
      break
    }
  }
  if (!base) {
    const up = ok("@{upstream}")
    if (up && up !== head) base = up
  }
  if (!base) {
    for (const m of ["origin/main", "origin/master", "main", "master"]) {
      const sha = ok(m)
      if (!sha || sha === head) continue
      const mb = git(cwd, "merge-base", head, sha).out.trim()
      if (mb && mb !== head) {
        base = mb
        break
      }
    }
  }
  if (!base) {
    const parent = ok("HEAD^")
    if (parent && parent !== head) base = parent
  }
  if (!base) return null
  return lines(git(cwd, "diff", "--name-only", `${base}..${head}`).out)
}

// Spec D44. The core decides the mode (registry push-gate, default advise); this only says what it would deny.
export function pushGate(db: Database, o: { cwd: string; command: string }): { ruleId: "push-gate"; message: string } | null {
  if (!o.command.includes("push")) return null
  const P = parse(o.command)
  const push = findPush(P, o.cwd)
  if (!push) return null

  if (!push.everything) {
    for (let n = push.index - 1; n >= 0; n--) {
      const g = gitSubcmd(P.commands[n], cdDir(P.dirs[n], o.cwd))
      if (g && g.dir === push.cwd && g.sub === "commit") {
        if (isChainedDocCommit(P, n, push.cwd, o.cwd)) return null
        break
      }
    }
  }

  const rev = git(push.cwd, "rev-parse", "HEAD", "--abbrev-ref", "HEAD")
  if (rev.code !== 0) return null // no commit, nothing to prove
  const [sha = "", rawBranch = ""] = rev.out.trim().split("\n")
  if (!sha) return null
  const current = rawBranch === "HEAD" ? "" : rawBranch
  const targets = push.refspecs.length
    ? push.refspecs.map((r) => {
        const dst = r.replace(/^\+/, "").split(":").pop() as string
        return (dst === "HEAD" ? current : dst).replace(/^refs\/heads\//, "")
      })
    : [current]

  if (!push.everything && targets.length > 0 && targets.every((t) => t && !MAIN.has(t)) && hasDraftPrCreate(P)) return null

  const b = bundleFor(db, sha, { preferGreen: true })
  if (b) {
    if (b.verdict === "green") return null
    if (!push.everything && !targets.some((t) => MAIN.has(t))) return null
  }

  const files = pushedFiles(push.cwd, sha, targets)
  if (files && files.length && files.every((f) => f.endsWith(".md"))) return null

  return { ruleId: "push-gate" as const, message: MESSAGE }
}
