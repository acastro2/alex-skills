import type { Database } from "bun:sqlite"
import { existsSync, readFileSync, realpathSync, statSync } from "node:fs"
import { dirname, join, resolve } from "node:path"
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

function chainedCommitKind(P: ReturnType<typeof parse>, commitIdx: number, dir: string, cwd: string): "doc" | "non-doc" | "unknown" {
  const c = P.commands[commitIdx]
  const g = c ? gitSubcmd(c, cdDir(P.dirs[commitIdx], cwd)) : null
  if (!g || g.sub !== "commit" || g.dir !== dir) return "unknown"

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
  if (commitPaths.length) return commitPaths.every(isDocPath) ? "doc" : "non-doc"
  if (allFlag) return "unknown"

  // Otherwise inspect every `git add` in the same dir before this commit.
  const added: string[] = []
  let addAll = false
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
        if (w === "-A" || w === "--all" || w === "-u" || w === "--update") addAll = true
        continue
      }
      added.push(w)
    }
  }
  if (added.some((p) => !isDocPath(p))) return "non-doc"
  return !addAll && added.length > 0 ? "doc" : "unknown"
}

// True when a `git commit` command in `dir` only commits doc/spec files (`.md` or `.canon`) staged earlier in the same command line.
export function isChainedDocCommit(P: ReturnType<typeof parse>, commitIdx: number, dir: string, cwd: string): boolean {
  return chainedCommitKind(P, commitIdx, dir, cwd) === "doc"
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

const HEX40 = /^[0-9a-f]{40}$/i

interface GitDirs {
  gitDir: string
  commonDir: string
  packed?: Map<string, string>
}

function findGitDirs(cwd: string): GitDirs | null {
  if (process.env.GIT_DIR || process.env.GIT_WORK_TREE) return null
  let cur: string
  try {
    cur = realpathSync(cwd)
  } catch {
    return null
  }
  if (/(?:^|\/)\.git(?:\/|$)/.test(cur)) return null
  for (;;) {
    const dotGit = join(cur, ".git")
    try {
      const st = statSync(dotGit)
      if (st.isDirectory()) return { gitDir: dotGit, commonDir: dotGit }
      if (st.isFile()) {
        const line = readFileSync(dotGit, "utf8").trim()
        if (line.startsWith("gitdir:")) {
          const gitDir = resolve(cur, line.slice(7).trim())
          let commonDir = gitDir
          const cf = join(gitDir, "commondir")
          if (existsSync(cf)) commonDir = resolve(gitDir, readFileSync(cf, "utf8").trim())
          return { gitDir, commonDir }
        }
      }
    } catch {}
    const parent = dirname(cur)
    if (parent === cur) return null
    cur = parent
  }
}

function resolveRef(dirs: GitDirs, ref: string, depth = 0): string | null {
  if (depth > 4) return null
  try {
    const raw = readFileSync(join(dirs.commonDir, ref), "utf8").trim()
    if (HEX40.test(raw)) return raw
    if (raw.startsWith("ref:")) return resolveRef(dirs, raw.slice(4).trim(), depth + 1)
  } catch {}
  if (!dirs.packed) {
    dirs.packed = new Map()
    try {
      for (const l of readFileSync(join(dirs.commonDir, "packed-refs"), "utf8").split("\n")) {
        if (!l || l[0] === "#" || l[0] === "^") continue
        const sp = l.indexOf(" ")
        if (sp === 40) dirs.packed.set(l.slice(41).trim(), l.slice(0, 40))
      }
    } catch {}
  }
  return dirs.packed.get(ref) ?? null
}

function readHeadAndBranch(cwd: string, dirs: GitDirs | null): { sha: string; branch: string } | null {
  if (dirs) {
    try {
      const raw = readFileSync(join(dirs.gitDir, "HEAD"), "utf8").trim()
      if (HEX40.test(raw)) return { sha: raw, branch: "" }
      if (raw.startsWith("ref:")) {
        const ref = raw.slice(4).trim()
        const sha = resolveRef(dirs, ref)
        if (sha) return { sha, branch: ref.startsWith("refs/heads/") ? ref.slice("refs/heads/".length) : "" }
      }
    } catch {}
  }
  const rev = git(cwd, "rev-parse", "HEAD", "--abbrev-ref", "HEAD")
  if (rev.code !== 0) return null
  const [sha = "", rawBranch = ""] = rev.out.trim().split("\n")
  if (!sha) return null
  return { sha, branch: rawBranch === "HEAD" ? "" : rawBranch }
}

const GIT_SHA_CACHE_MAX = 64
const mergeBaseCache = new Map<string, string>()
const diffFilesCache = new Map<string, string[] | null>()

function cacheSet<V>(m: Map<string, V>, k: string, v: V): V {
  if (m.size >= GIT_SHA_CACHE_MAX) {
    const oldest = m.keys().next().value
    if (oldest !== undefined) m.delete(oldest)
  }
  m.set(k, v)
  return v
}

// What this push adds: a diff against the remote copy of the target, else against main, else the parent.
function pushedFiles(cwd: string, head: string, targets: string[], dirs: GitDirs | null): string[] | null {
  const ok = (rev: string) => git(cwd, "rev-parse", "--verify", "--quiet", `${rev}^{commit}`).out.trim()
  const refSha = (ref: string, rev: string) => (dirs ? resolveRef(dirs, ref) ?? "" : ok(rev))
  const repoKey = dirs?.commonDir ?? ""
  let base = ""
  for (const t of targets) {
    if (!t) continue
    const sha = refSha(`refs/remotes/origin/${t}`, `origin/${t}`)
    if (sha && sha !== head) {
      base = sha
      break
    }
  }
  if (!base && !dirs) {
    const up = ok("@{upstream}")
    if (up && up !== head) base = up
  }
  if (!base) {
    const seen = new Set<string>([head])
    for (const [ref, rev] of [
      ["refs/remotes/origin/main", "origin/main"],
      ["refs/remotes/origin/master", "origin/master"],
      ["refs/heads/main", "main"],
      ["refs/heads/master", "master"],
    ] as const) {
      const sha = refSha(ref, rev)
      if (!sha || seen.has(sha)) continue
      seen.add(sha)
      const mbKey = repoKey ? `${repoKey}\0${head}\0${sha}` : ""
      const mb = mbKey && mergeBaseCache.has(mbKey) ? mergeBaseCache.get(mbKey)! : cacheSet(mergeBaseCache, mbKey || `${cwd}\0${head}\0${sha}`, git(cwd, "merge-base", head, sha).out.trim())
      if (mb && mb !== head) {
        base = mb
        break
      }
    }
  }
  const range = base ? `${base}..${head}` : "HEAD^..HEAD"
  const diffKey = repoKey ? `${repoKey}\0${base || "HEAD^"}\0${head}` : ""
  if (diffKey && diffFilesCache.has(diffKey)) return diffFilesCache.get(diffKey)!
  const diff = git(cwd, "diff", "--no-renames", "--name-only", range)
  const out = diff.code !== 0 ? null : lines(diff.out)
  return diffKey ? cacheSet(diffFilesCache, diffKey, out) : out
}

// Spec D44. The core decides the mode (registry push-gate, default advise); this only says what it would deny.
export function pushGate(db: Database, o: { cwd: string; command: string }): { ruleId: "push-gate"; message: string } | null {
  if (!o.command.includes("push")) return null
  const P = parse(o.command)
  const push = findPush(P, o.cwd)
  if (!push) return null

  let chainedNonDoc = false
  if (!push.everything) {
    for (let n = push.index - 1; n >= 0; n--) {
      const g = gitSubcmd(P.commands[n], cdDir(P.dirs[n], o.cwd))
      if (g && g.dir === push.cwd && g.sub === "commit") {
        const kind = chainedCommitKind(P, n, push.cwd, o.cwd)
        if (kind === "doc") return null
        if (kind === "non-doc") chainedNonDoc = true
        break
      }
    }
    if (push.refspecs.length) {
      const explicit = push.refspecs.map((r) => r.replace(/^\+/, "").split(":").pop()!.replace(/^refs\/heads\//, ""))
      if (explicit.every((t) => t && t !== "HEAD" && !MAIN.has(t)) && hasDraftPrCreate(P)) return null
    }
  }

  const dirs = findGitDirs(push.cwd)
  const hb = readHeadAndBranch(push.cwd, dirs)
  if (!hb) return null // no commit, nothing to prove
  const { sha, branch: current } = hb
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

  if (chainedNonDoc) return { ruleId: "push-gate" as const, message: MESSAGE }

  const files = pushedFiles(push.cwd, sha, targets, dirs)
  if (files && files.length && files.every((f) => f.endsWith(".md"))) return null

  return { ruleId: "push-gate" as const, message: MESSAGE }
}
