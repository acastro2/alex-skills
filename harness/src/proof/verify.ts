import type { Database } from "bun:sqlite"
import { createHash } from "node:crypto"
import { closeSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { basename, dirname, join, relative } from "node:path"
import { append, upsertSession } from "../ledger/journal.ts"
import { ulid } from "../ledger/ulid.ts"
import { parse } from "../shell/parse.ts"
import { digestOf, type Bundle, type Rerun, type Verdict, type Verified } from "./bundle.ts"

const TIMEOUT_MS = 10 * 60 * 1000
const MUTANT_TIMEOUT_MS = 120 * 1000
const MAX_MUTANTS = 4
const TAIL_LINES = 40

// Keep in sync with the `general` deny list in ~/.config/opencode/opencode.jsonc.
export const TEST_GLOBS = [
  "tests/**",
  "**/tests/**",
  "test/**",
  "**/test/**",
  "**/__tests__/**",
  "**/testdata/**",
  "**/e2e/**",
  "**/__snapshots__/**",
  "**/*.test.*",
  "**/*.spec.*",
  "**/test_*.py",
  "**/*_test.*",
  "**/conftest.py",
  "**/*.tftest.hcl",
]

export interface VerifyOpts {
  session: string
  cwd: string
  commands: string[]
  baseSha?: string
  testGlobs?: string[]
  testsIntended?: string[]
  workerId?: string
  claimed?: unknown
  uiProof?: string[]
  summary?: string
  knownGaps?: string
  // A dirty tree is verified as a snapshot commit of the working tree (workers do not commit). Off: a dirty tree is partial.
  snapshot?: boolean
  taskKind?: string | null
}

const BUGFIX_KINDS = new Set(["bugfix", "bug-fix", "fix"])
const isBugfixKind = (k?: string | null): boolean => !!k && BUGFIX_KINDS.has(k.trim().toLowerCase())

export function git(cwd: string, ...args: string[]): { code: number; out: string; err: string } {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  return { code: p.exitCode ?? 1, out: p.stdout.toString(), err: p.stderr.toString() }
}

function gitOk(cwd: string, ...args: string[]): string {
  const r = git(cwd, ...args)
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed: ${r.err.trim()}`)
  return r.out
}

const lines = (s: string) => s.split("\n").filter(Boolean)
const sha256 = (b: Buffer | string) => createHash("sha256").update(b).digest("hex")

const TRIVIAL_PROGS = new Set(["true", "false", ":", "echo", "printf", "cd"])
const isTrivialSimple = (c: string[]): boolean => {
  if (!c.length) return true
  const [prog, arg] = c
  return TRIVIAL_PROGS.has(prog!) || (prog === "exit" && (c.length === 1 || arg === "0"))
}
const isTrivial = (cmd: string): boolean => {
  const P = parse(cmd)
  if (P.opaque.length > 0) return false
  return P.commands.every(isTrivialSimple)
}

const RUNNER_CONFIG = /^(?:package\.json|bunfig\.toml|Makefile|pytest\.ini|pyproject\.toml|(?:vitest|jest)\.config\..+)$/

function changedRunnerConfigs(cwd: string, base: string, head: string): string[] {
  const out: string[] = []
  for (const line of lines(gitOk(cwd, "-c", "core.quotepath=false", "diff", "--raw", "--no-renames", `${base}..${head}`))) {
    const m = /^:(\d+)\s+(\d+)\s+\S+\s+\S+\s+\S+\t(.+)$/.exec(line)
    if (!m) continue
    const [, oldMode, newMode, file] = m
    const name = basename(file)
    const execVerify = name === "verify" && [oldMode, newMode].some((mode) => mode === "100755" || mode === "120000")
    if (RUNNER_CONFIG.test(name) || execVerify) out.push(file)
  }
  return out
}

const ANSI = /\x1b\[[0-9;]*[a-zA-Z]/g

// Returns the missing tool or module name when a failing rerun tail shows an environment/dependency
// failure rather than a code or assertion failure; returns null for real failures.
export function classifyInfra(tailRaw: string): string | null {
  const tail = tailRaw.replace(ANSI, "")
  let m = /(?:^|\n)(?:\/(?:usr\/)?bin\/)?(?:sh|dash):\s*(?:\d+:\s*)?([^\n:]+):\s*(?:not found|Too many levels of symbolic links)\b/.exec(tail)
  if (m) return m[1]!.trim()
  m = /(?:^|\n)(?:\/(?:usr\/)?bin\/)?(?:bash|zsh):\s*(?:line \d+:\s*)?([^\n:]+):\s*command not found\b/.exec(tail)
  if (m) return m[1]!.trim()
  m = /(?:^|\n)([^\n:]+):\s*command not found\b/.exec(tail)
  if (m) return m[1]!.trim()
  m = /(?:^|\n)env:\s*['‘]?([^\s'’]+)['’]?:\s*No such file or directory\b/.exec(tail)
  if (m) return m[1]!.trim()
  m = /mise ERROR No version is set for shim:\s*([^\s.]+)/.exec(tail)
  if (m) return m[1]!.trim()
  if (/To get access to the TypeScript compiler,\s*tsc\b/.test(tail)) return "tsc"
  m = /(?:^|\n)(?:E\s+)?(?:ModuleNotFoundError:\s*|[^\n]*python[^\n]*:\s*)No module named ['"]?([^\s'"]+)['"]?/.exec(tail)
  if (m) return m[1]!.trim()
  m = /Cannot find package ['"]([^'"]+)['"]/.exec(tail)
  if (m) return m[1]!.trim()
  m = /Cannot find module ['"]([^./'"][^'"]*)['"]/.exec(tail)
  if (m) return m[1]!.trim()
  if (/\bERR_MODULE_NOT_FOUND\b/.test(tail)) return "node module"
  if (/Local package\.json exists, but node_modules missing/.test(tail)) return "node_modules"
  return null
}

function verdictOf(clean: boolean, reruns: Rerun[], commands: string[], configChanged: string[] = []): Verified {
  if (!reruns.length) return { clean, reruns, verdict: "partial", reason: "no acceptance commands" }
  const failed = reruns.filter((r) => r.exit !== 0)
  if (failed.length) {
    const infraTools = failed.map((r) => classifyInfra(r.tail))
    if (infraTools.every((t): t is string => t !== null)) {
      return { clean, reruns, verdict: "infra", reason: [...new Set(infraTools)].join(", ") }
    }
    return { clean, reruns, verdict: "red" }
  }
  const reasons: string[] = []
  const checked = commands.length ? commands : reruns.map((r) => r.command)
  if (checked.every(isTrivial)) reasons.push("trivial acceptance")
  if (configChanged.length) reasons.push(`runner config changed: ${configChanged.join(", ")}`)
  return reasons.length ? { clean, reruns, verdict: "partial", reason: reasons.join("; ") } : { clean, reruns, verdict: "green" }
}

function blob(cwd: string, rev: string, path: string): string | null {
  const p = Bun.spawnSync(["git", "show", `${rev}:${path}`], { cwd, stdout: "pipe", stderr: "pipe" })
  return p.exitCode === 0 ? sha256(Buffer.from(p.stdout)) : null
}

function filesAt(cwd: string, rev: string, globs: string[]): string[] {
  const matchers = globs.map((g) => new Bun.Glob(g))
  return lines(gitOk(cwd, "ls-tree", "-r", "--full-tree", "--name-only", rev)).filter((f) => matchers.some((m) => m.match(f)))
}

// shortcut: the repo's verify is read from the head tree, so a worker could edit it. Upgrade: restore it from base.
function repoVerify(root: string): string | null {
  const pkg = join(root, "package.json")
  if (existsSync(pkg)) {
    try {
      if (JSON.parse(readFileSync(pkg, "utf8")).scripts?.["harness.verify"]) return `${JSON.stringify(process.execPath)} run harness.verify`
    } catch {
      // not valid JSON: no verify from here
    }
  }
  const exe = join(root, "verify")
  if (existsSync(exe) && statSync(exe).isFile() && (statSync(exe).mode & 0o111) !== 0) return "./verify"
  const mk = join(root, "Makefile")
  if (existsSync(mk) && /^verify:/m.test(readFileSync(mk, "utf8"))) return "make verify"
  return null
}

async function runCommand(
  command: string,
  cwd: string,
  env?: Record<string, string | undefined>,
  timeoutMs = TIMEOUT_MS,
): Promise<Rerun> {
  const dir = mkdtempSync(join(tmpdir(), "harness-run-"))
  const file = join(dir, "out")
  // Output goes to a file, not a pipe: a child that outlives a timeout cannot hold the read open.
  const fd = openSync(file, "w")
  try {
    const p = Bun.spawn(["sh", "-c", command], { cwd, env, stdin: "ignore", stdout: fd, stderr: fd, timeout: timeoutMs, killSignal: "SIGKILL" })
    const code = await p.exited
    const timedOut = p.signalCode === "SIGKILL"
    closeSync(fd)
    const tail = lines(readFileSync(file, "utf8")).slice(-TAIL_LINES).join("\n")
    const minutes = Math.round(timeoutMs / 60000)
    return { command, exit: timedOut ? 124 : (code ?? 1), tail: timedOut ? `${tail}\n[timed out after ${minutes} minutes]`.trim() : tail }
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
}

function localRewriter(o: VerifyOpts, wt: string): (c: string) => string {
  const top = git(o.cwd, "rev-parse", "--show-toplevel").out.trim() || o.cwd
  const homes = [...new Set([top, realOr(top)])].sort((a, b) => b.length - a.length)
  return (c: string) => homes.reduce((s, h) => s.split(h).join(wt), c)
}

// Reruns the contract acceptance on the recorded base commit in its own clean worktree.
async function baseReproducer(o: VerifyOpts, base: string): Promise<{ reruns: Rerun[]; reproducer: boolean }> {
  const tmp = mkdtempSync(join(tmpdir(), "harness-base-"))
  const bwt = join(tmp, "wt")
  const reruns: Rerun[] = []
  try {
    gitOk(o.cwd, "worktree", "add", "--detach", bwt, base)
    const binDirs = linkDeps(o.cwd, bwt)
    const runEnv = binDirs.length ? { ...process.env, PATH: [...binDirs, process.env.PATH ?? ""].filter(Boolean).join(":") } : undefined
    const local = localRewriter(o, bwt)
    for (const c of o.commands) reruns.push({ ...(await runCommand(local(c), bwt, runEnv)), command: c })
  } finally {
    git(o.cwd, "worktree", "remove", "--force", bwt)
    rmSync(tmp, { recursive: true, force: true })
  }
  const reproducer = reruns.some((r) => r.exit !== 0 && classifyInfra(r.tail) === null)
  return { reruns, reproducer }
}

const SOURCE_EXT = /\.(?:ts|tsx|js|jsx|mjs|cjs|py|go|rs|java|kt|kts|cs|c|h|cc|cpp|hpp|rb|php|swift|scala|tf)$/

interface Mutant {
  file: string
  line: number
  before: string
  after: string
}

function replaceOnce(line: string, at: number, len: number, repl: string): string {
  return line.slice(0, at) + repl + line.slice(at + len)
}

// Fixed operator order: the first operator group found on the line wins, so mutant choice is deterministic.
function mutateLine(line: string): string | null {
  let m = /!==|===/.exec(line)
  if (m) return replaceOnce(line, m.index, 3, m[0] === "===" ? "!==" : "===")

  for (let i = 0; i < line.length; i++) {
    if (line.startsWith("==", i)) {
      if (line[i - 1] === "=" || line[i - 1] === "!" || line[i + 2] === "=") continue
      return replaceOnce(line, i, 2, "!=")
    }
    if (line.startsWith("!=", i)) {
      if (line[i + 2] === "=") continue
      return replaceOnce(line, i, 2, "==")
    }
  }

  for (let i = 0; i < line.length; i++) {
    if (line.startsWith(">=", i)) {
      if (line[i - 1] === ">") continue
      return replaceOnce(line, i, 2, ">")
    }
    if (line[i] === ">") {
      const prev = line[i - 1] ?? ""
      const next = line[i + 1] ?? ""
      if (next === "=" || next === ">" || prev === "=" || prev === "-" || prev === ">") continue
      return replaceOnce(line, i, 1, ">=")
    }
  }

  for (let i = 0; i < line.length; i++) {
    if (line.startsWith("<=", i)) {
      if (line[i - 1] === "<") continue
      return replaceOnce(line, i, 2, "<")
    }
    if (line[i] === "<") {
      if (line.startsWith("<!--", i)) continue
      const prev = line[i - 1] ?? ""
      const next = line[i + 1] ?? ""
      if (next === "=" || next === "<" || prev === "<" || prev === "-") continue
      return replaceOnce(line, i, 1, "<=")
    }
  }

  for (let i = 0; i < line.length; i++) {
    if (line.startsWith("&&", i)) return replaceOnce(line, i, 2, "||")
    if (line.startsWith("||", i)) return replaceOnce(line, i, 2, "&&")
  }

  m = /\b(true|false)\b/.exec(line)
  if (m) return replaceOnce(line, m.index, m[0].length, m[0] === "true" ? "false" : "true")
  m = /\b(True|False)\b/.exec(line)
  if (m) return replaceOnce(line, m.index, m[0].length, m[0] === "True" ? "False" : "True")

  for (let i = 0; i < line.length; i++) {
    if (line.startsWith(" and ", i)) return replaceOnce(line, i, 5, " or ")
    if (line.startsWith(" or ", i)) return replaceOnce(line, i, 4, " and ")
  }
  return null
}

function mutantCandidates(o: VerifyOpts, changed: string[], base: string, head: string): Mutant[] {
  const globs = [...new Set([...TEST_GLOBS, ...(o.testGlobs ?? [])])]
  const matchers = globs.map((g) => new Bun.Glob(g))
  const files = changed.filter((f) => SOURCE_EXT.test(f) && !f.endsWith(".md") && !matchers.some((m) => m.match(f))).sort()
  const out: Mutant[] = []
  outer: for (const file of files) {
    const d = git(o.cwd, "diff", "-U0", `${base}..${head}`, "--", file)
    if (d.code !== 0) continue
    let newLine = 0
    for (const l of d.out.split("\n")) {
      const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(l)
      if (h) {
        newLine = Number(h[1])
        continue
      }
      if (!newLine) continue
      if (l.startsWith("+++")) continue
      if (l.startsWith("+")) {
        const before = l.slice(1)
        const after = mutateLine(before)
        if (after !== null) {
          out.push({ file, line: newLine, before, after })
          if (out.length >= MAX_MUTANTS) break outer
        }
        newLine++
      } else if (l.startsWith(" ")) {
        newLine++
      }
    }
  }
  return out
}

async function applyMutants(
  wt: string,
  commands: string[],
  runEnv: Record<string, string | undefined> | undefined,
  local: (c: string) => string,
  candidates: Mutant[],
): Promise<{ checked: number; killed: number; survived: number; skipped: number; score: number; survivors: Mutant[] }> {
  let killed = 0
  let survived = 0
  let skipped = 0
  const survivors: Mutant[] = []
  for (const m of candidates) {
    const abs = join(wt, m.file)
    const original = readFileSync(abs)
    let applied = false
    try {
      const arr = original.toString("utf8").split("\n")
      const idx = m.line - 1
      if (idx < 0 || idx >= arr.length) continue
      const line = arr[idx]!
      const cr = line.endsWith("\r") ? "\r" : ""
      if (line.slice(0, line.length - cr.length) !== m.before) continue
      arr[idx] = m.after + cr
      writeFileSync(abs, arr.join("\n"))
      applied = true
      let allZero = true
      let realFail = false
      let infraFail = false
      for (const c of commands) {
        const r = await runCommand(local(c), wt, runEnv, MUTANT_TIMEOUT_MS)
        if (r.exit === 0) continue
        allZero = false
        if (r.exit === 124 || classifyInfra(r.tail) === null) realFail = true
        else infraFail = true
      }
      if (realFail) killed++
      else if (allZero) {
        survived++
        survivors.push(m)
      } else if (infraFail) skipped++
    } finally {
      if (applied) writeFileSync(abs, original)
    }
  }
  const checked = killed + survived
  return { checked, killed, survived, skipped, score: checked ? killed / checked : 1, survivors }
}

function store(
  db: Database,
  o: VerifyOpts,
  head: string,
  verdict: Verdict,
  did: Record<string, any>,
  verified: Verified,
): Bundle {
  const id = ulid()
  const row = {
    head_sha: head,
    verdict,
    did_json: JSON.stringify(did),
    works_json: JSON.stringify({ claimed: o.claimed ?? null, ui_proof: o.uiProof ?? [] }),
    verified_json: JSON.stringify(verified),
    summary: o.summary ?? null,
    known_gaps: o.knownGaps ?? null,
  }
  const seq = db
    .transaction(() => {
      upsertSession(db, { id: o.session, tool: "unknown" })
      const seq = append(db, {
        session_id: o.session,
        event: "bundle",
        outcome: verdict,
        data: { bundleId: id, verdict, head_sha: head, digest: digestOf(row) },
      })
      db.query(
        `insert into bundles(id, worker_id, session_id, journal_seq, head_sha, did_json, works_json, verified_json, verdict, summary, known_gaps)
         values(?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(id, o.workerId ?? null, o.session, seq, head, row.did_json, row.works_json, row.verified_json, verdict, row.summary, row.known_gaps)
      return seq
    })
    .immediate()
  if (head) git(o.cwd, "-c", "user.name=harness", "-c", "user.email=harness@localhost", "notes", "--ref=harness", "add", "-f", "-m", `Verified: ${verdict} ${id}`, head)
  return {
    id,
    sessionId: o.session,
    workerId: o.workerId ?? null,
    journalSeq: seq,
    headSha: head,
    verdict,
    did,
    works: JSON.parse(row.works_json),
    verified,
    summary: row.summary,
    knownGaps: row.known_gaps,
  }
}

// A commit of the working tree on top of HEAD, built in a temporary index so the checkout, its index and
// its refs stay as they are. The commit is unreferenced; git prunes it later.
function snapshotCommit(cwd: string): string {
  const tmp = mkdtempSync(join(tmpdir(), "harness-snap-"))
  try {
    const env = {
      ...process.env,
      GIT_INDEX_FILE: join(tmp, "index"),
      GIT_AUTHOR_NAME: "harness",
      GIT_AUTHOR_EMAIL: "harness@localhost",
      GIT_COMMITTER_NAME: "harness",
      GIT_COMMITTER_EMAIL: "harness@localhost",
    }
    const run = (...args: string[]) => {
      const p = Bun.spawnSync(["git", ...args], { cwd, env, stdout: "pipe", stderr: "pipe" })
      if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")} failed: ${p.stderr.toString().trim()}`)
      return p.stdout.toString().trim()
    }
    run("read-tree", "HEAD")
    run("add", "-A")
    const tree = run("write-tree")
    return run("commit-tree", tree, "-p", "HEAD", "-m", "harness snapshot of uncommitted work")
  } finally {
    rmSync(tmp, { recursive: true, force: true })
  }
}

const realOr = (p: string): string => {
  try {
    return realpathSync(p)
  } catch {
    return p
  }
}

const isAncestor = (cwd: string, a: string, b: string) => git(cwd, "merge-base", "--is-ancestor", a, b).code === 0

// The base to diff against and to restore tests from. A worker that rebased onto a moved main has main's progress
// between its recorded base and the fork point under its head. That progress is main's, not the worker's, so the base
// is the fork point from the default branch. A fork point equal to HEAD means the work sits on main itself: keep the
// recorded base then, or no worker change would be left to check.
// With no default branch that holds the recorded base, keep it: under HEAD it is fine; elsewhere note the gap.
function effectiveBase(cwd: string, recorded: string, head: string): { base: string; gap?: string } {
  for (const m of ["origin/HEAD", "origin/main", "origin/master", "main", "master"]) {
    const tip = git(cwd, "rev-parse", "--verify", "--quiet", `${m}^{commit}`).out.trim()
    if (!tip || !isAncestor(cwd, recorded, tip)) continue
    const mb = git(cwd, "merge-base", head, tip).out.trim()
    if (mb && mb !== head) return { base: mb }
  }
  if (isAncestor(cwd, recorded, head)) return { base: recorded }
  return { base: recorded, gap: `base not an ancestor: ${recorded.slice(0, 12)} is not under HEAD or a default branch, so tests restore from it as recorded` }
}

// Default base when the caller passes no baseSha (e.g. the `verify` MCP tool) or when a recorded base
// is not in this repo: fork point from origin's default branch. Returns null when no ref resolves.
function defaultBase(cwd: string, head = "HEAD"): string | null {
  for (const ref of ["origin/main", "origin/HEAD", "origin/master"]) {
    const r = git(cwd, "merge-base", head, ref)
    const sha = r.out.trim()
    if (r.code === 0 && sha) return sha
  }
  return null
}

export async function verify(db: Database, opts: VerifyOpts): Promise<Bundle> {
  let o = opts
  // A worktree that landed is removed; spawning in it fails as "posix_spawn 'git' ENOENT", which names the wrong thing.
  if (!existsSync(o.cwd)) throw new Error(`cwd does not exist: ${o.cwd} (a landed worktree is removed after its push; verify where the code is now)`)
  // Terminal work (a host, /etc, a scratch dir) has no repo: run the checks where they are and record the end state.
  // No sha, so push-gate never matches this bundle; stop-proof accepts it.
  if (git(o.cwd, "rev-parse", "--is-inside-work-tree").code !== 0) {
    const reruns: Rerun[] = []
    for (const c of o.commands) reruns.push({ ...(await runCommand(c, o.cwd)), command: c })
    const verified = verdictOf(true, reruns, o.commands)
    return store(db, o, "", verified.verdict, { base_sha: null, head_sha: null, no_git: true, cwd: o.cwd }, verified)
  }
  const clean = gitOk(o.cwd, "status", "--porcelain").trim() === ""
  const snapshot = !clean && o.snapshot === true
  const head = snapshot ? snapshotCommit(o.cwd) : gitOk(o.cwd, "rev-parse", "HEAD").trim()

  // A recorded base can be gone from this repo (a rebase, a gc, a fetch that pruned it). Verify against HEAD then
  // and name the gap, instead of reporting the worker red for a base that is no longer there.
  let base: string | undefined
  let baseSha: string | null = o.baseSha ?? null
  if (o.baseSha) {
    const baseThere = git(o.cwd, "rev-parse", "--verify", "-q", `${o.baseSha}^{commit}`).code === 0
    if (!baseThere) {
      const def = defaultBase(o.cwd, head)
      if (def) {
        base = def
        const gap = `recorded base ${o.baseSha.slice(0, 12)} is not in this repo; fell back to merge-base ${def.slice(0, 12)} with origin's default branch`
        o = { ...o, knownGaps: [o.knownGaps, gap].filter(Boolean).join("\n") }
      } else {
        const gap = `recorded base ${o.baseSha.slice(0, 12)} is not in this repo, so tests restore from HEAD`
        o = { ...o, knownGaps: [o.knownGaps, gap].filter(Boolean).join("\n") }
      }
    } else {
      const eff = effectiveBase(o.cwd, o.baseSha, head)
      base = eff.base
      if (eff.gap) o = { ...o, knownGaps: [o.knownGaps, eff.gap].filter(Boolean).join("\n") }
    }
  } else {
    const def = defaultBase(o.cwd, head)
    if (def) {
      base = def
      baseSha = def
    }
  }

  const intended = new Set(
    (o.testsIntended ?? [])
      .map((p) => p.trim().replace(/^\.\//, ""))
      .filter((p) => p && !p.startsWith("/") && !p.split("/").includes("..") && !/[*?[\]]/.test(p)),
  )

  const changed = base ? lines(gitOk(o.cwd, "diff", "--name-only", `${base}..${head}`)) : []
  const did: Record<string, any> = {
    base_sha: baseSha,
    ...(base && base !== baseSha ? { effective_base_sha: base } : {}),
    head_sha: head,
    commits: lines(gitOk(o.cwd, "log", "--format=%H %s", base ? `${base}..${head}` : "-1")),
    diff_stat: base ? gitOk(o.cwd, "diff", "--stat", `${base}..${head}`).trim() : "",
    test_hashes: {} as Record<string, { base: string | null; head: string | null }>,
    tests_changed: [] as string[],
    tests_intended: [...intended].sort(),
    ...(snapshot ? { snapshot: true } : {}),
  }

  if (!clean && !snapshot) return store(db, o, head, "partial", did, { clean, reruns: [], verdict: "partial", reason: "uncommitted changes" })
  if (!o.commands.length && changed.length && changed.every((f) => f.endsWith(".md")))
    return store(db, o, head, "green", did, { clean, reruns: [], verdict: "green", reason: "docs only" })

  let restore: string[] = []
  let drop: string[] = []
  if (base) {
    const globs = o.testGlobs?.length ? o.testGlobs : TEST_GLOBS
    const baseTests = filesAt(o.cwd, base, globs)
    const headTests = filesAt(o.cwd, head, globs)
    const baseSet = new Set(baseTests)
    const all = new Set([...baseTests, ...headTests])
    for (const f of [...all].sort()) {
      const h = { base: blob(o.cwd, base, f), head: blob(o.cwd, head, f) }
      did.test_hashes[f] = h
      if (h.base !== h.head) did.tests_changed.push(f)
    }
    // Restore base tests and drop undeclared worker-added tests only when the caller asks for anti-cheat restore
    // (worker verify passes testGlobs); keep the worker's version of files explicitly declared under TESTS-CHANGED.
    if (o.testGlobs?.length) {
      restore = baseTests.filter((f) => !intended.has(f))
      drop = headTests.filter((f) => !baseSet.has(f) && !intended.has(f))
    }
  }

  const tmp = mkdtempSync(join(tmpdir(), "harness-verify-"))
  const wt = join(tmp, "wt")
  const reruns: Rerun[] = []
  try {
    gitOk(o.cwd, "worktree", "add", "--detach", wt, head)
    if (base && restore.length) gitOk(wt, "checkout", base, "--", ...restore)
    for (const f of drop) rmSync(join(wt, f), { force: true })
    const binDirs = linkDeps(o.cwd, wt)
    const runEnv = binDirs.length ? { ...process.env, PATH: [...binDirs, process.env.PATH ?? ""].filter(Boolean).join(":") } : undefined
    const commands = [...o.commands]
    const committed = repoVerify(wt)
    if (committed && !commands.includes(committed)) commands.push(committed)
    // A command that names the source folder (`cd <worktree> && bun test`) must run in this copy of the recorded sha,
    // not in the live folder, which may change while it runs (seen live 2026-11-28). Longest path first.
    const local = localRewriter(o, wt)
    for (const c of commands) reruns.push({ ...(await runCommand(local(c), wt, runEnv)), command: c })

    const configChanged = base ? changedRunnerConfigs(o.cwd, base, head) : []
    let verified = verdictOf(clean, reruns, o.commands, configChanged)

    if (verified.verdict === "green" && isBugfixKind(o.taskKind) && base && o.commands.length > 0) {
      const baseRun = await baseReproducer(o, base)
      did.base_reruns = baseRun.reruns
      did.reproducer = baseRun.reproducer
      if (!baseRun.reproducer) {
        const failed = baseRun.reruns.filter((r) => r.exit !== 0)
        const tools = [...new Set(failed.map((r) => classifyInfra(r.tail)).filter((t): t is string => t !== null))]
        const reason = failed.length ? `no reproducer: base run blocked by missing tool: ${tools.join(", ")}` : "no reproducer: acceptance passes on base"
        verified = { ...verified, verdict: "partial", reason }
      }
    }

    if (verified.verdict === "green" && base) {
      const candidates = mutantCandidates(o, changed, base, head)
      if (candidates.length) {
        const mutation = await applyMutants(wt, commands, runEnv, local, candidates)
        did.mutation = mutation
        if (mutation.survived > 0) {
          const s = mutation.survivors[0]!
          verified = { ...verified, verdict: "partial", reason: `mutation survived: ${s.file}:${s.line} \`${s.before}\` -> \`${s.after}\`` }
        }
      }
    }

    return store(db, o, head, verified.verdict, did, verified)
  } finally {
    git(o.cwd, "worktree", "remove", "--force", wt)
    rmSync(tmp, { recursive: true, force: true })
  }
}

const SKIP_DIRS = new Set([".git", "dist", "build", "target", ".next", ".turbo", "__pycache__", ".pytest_cache", ".mypy_cache", ".ruff_cache", ".cache", "coverage"])
const VENV_DIR = /^\.venv(?:[-_].+)?$/

// The re-run worktree has only tracked files. Link the source checkout's installed
// dependencies (node_modules and .venv* at any depth) and return their bin dirs for PATH
// so acceptance commands can run against the exact verified commit.
function linkDeps(cwd: string, wt: string): string[] {
  const top = Bun.spawnSync(["git", "rev-parse", "--show-toplevel"], { cwd, stdout: "pipe", stderr: "ignore" })
  const root = top.exitCode === 0 ? top.stdout.toString().trim() : cwd
  const binDirs: string[] = []
  const queue = [root]
  while (queue.length) {
    const dir = queue.shift()!
    let entries
    try {
      entries = readdirSync(dir, { withFileTypes: true })
    } catch {
      continue
    }
    for (const e of entries) {
      const full = join(dir, e.name)
      const isNm = e.name === "node_modules"
      const isVenv = VENV_DIR.test(e.name)
      if (isNm || isVenv) {
        try {
          if (!statSync(full).isDirectory()) continue
        } catch {
          continue
        }
        const target = join(wt, relative(root, full))
        if (!existsSync(dirname(target))) continue
        let targetExists = false
        try {
          lstatSync(target)
          targetExists = true
        } catch {}
        if (!targetExists) {
          try {
            symlinkSync(realOr(full), target, "dir")
          } catch {}
        }
        const bin = join(target, isNm ? ".bin" : "bin")
        if (existsSync(bin)) binDirs.push(bin)
        continue
      }
      if (e.isDirectory() && !e.isSymbolicLink() && !SKIP_DIRS.has(e.name)) queue.push(full)
    }
  }
  return binDirs
}
