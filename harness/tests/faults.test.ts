// Fail-closed: when the harness breaks, the guard rules still deny (docs/specs/harness-safety.md).
// Each test runs the real hook command lines that install.ts writes, or the real OpenCode plugin, with one fault:
//   c = the ledger is locked, d = bun is missing, f = the core throws (state dir not writable).
// Temp state dirs and a temp HOME only. The real settings.json, ledger and bun link are never touched.
import { afterAll, beforeAll, describe, expect, test } from "bun:test"
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
// PATH with this bun first: verify and CI run with a PATH that may not hold bun.
const BUN_PATH = `${dirname(process.execPath)}:${process.env.PATH ?? "/usr/bin:/bin"}`
import { openLedger } from "../src/ledger/db.ts"

const ROOT = join(import.meta.dir, "..")
const HOOK = join(ROOT, "bin", "hook")

let T: string
let REPO: string
let HOME: string
let ADAPTER: string
let LITE: string
let STOP: string
const holders: { kill: () => void }[] = []

type Tool = "Bash" | "Edit"
interface Row {
  rule: string
  label: string
  tool: Tool
  command?: string
  file?: string
}
let ROWS: Row[] = []

const sh = (cmd: string[], cwd: string) => Bun.spawnSync(cmd, { cwd, stdout: "pipe", stderr: "pipe" })

beforeAll(async () => {
  T = mkdtempSync(join(tmpdir(), "harness-faults-"))
  HOME = join(T, "home")
  mkdirSync(HOME)
  REPO = join(T, "repo")
  mkdirSync(REPO)
  for (const c of [["init", "-q", "-b", "main"], ["config", "user.email", "f@f"], ["config", "user.name", "f"], ["config", "commit.gpgsign", "false"]]) sh(["git", ...c], REPO)
  writeFileSync(join(REPO, "a.txt"), "x\n")
  sh(["git", "add", "a.txt"], REPO)
  sh(["git", "commit", "-q", "-m", "init"], REPO)

  // The real install, into a temp settings file: its command lines are what Claude Code would run.
  const settings = join(T, "settings.json")
  const p = Bun.spawn([process.execPath, "src/install.ts", "--no-mcp", "--claude-settings", settings, "--opencode-plugins", join(T, "plugins")], {
    cwd: ROOT,
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HARNESS_STATE_DIR: join(T, "install-state") },
  })
  const [err, code] = await Promise.all([new Response(p.stderr).text(), p.exited])
  expect(code, err).toBe(0)
  const pre = JSON.parse(await Bun.file(settings).text()).hooks as Record<string, { matcher?: string; hooks: { command: string }[] }[]>
  const cmd = (event: string, needle: string) => pre[event]!.flatMap((g) => g.hooks).find((h) => h.command.includes(needle))!.command
  ADAPTER = cmd("PreToolUse", "claude.ts")
  LITE = cmd("PreToolUse", "guard-lite.ts")
  STOP = cmd("Stop", "claude.ts")

  ROWS = [
    { rule: "ledger-write", label: "ledger-write", tool: "Bash", command: "echo hi > ~/.local/state/harness/ledger.db" },
    { rule: "harness-self", label: "harness-self", tool: "Bash", command: "harness off" },
    { rule: "harness-config-write", label: "harness-config-write", tool: "Bash", command: "sed -i s/a/b/ ~/.claude/settings.json" },
    { rule: "main-checkout-write", label: "main-checkout-write", tool: "Bash", command: "git commit --allow-empty -m x" },
    { rule: "push-gate", label: "push-gate", tool: "Bash", command: "git push origin main" },
    { rule: "page-port", label: "page-port", tool: "Bash", command: "curl -s http://localhost:4317/api/state" },
    { rule: "recursive-delete", label: "recursive-delete", tool: "Bash", command: "rm -rf /home/x/repo" },
    { rule: "destructive-git", label: "destructive-git", tool: "Bash", command: "git reset --hard" },
    { rule: "merge-in-shell", label: "merge-in-shell", tool: "Bash", command: "gh pr merge 1" },
    { rule: "ledger-write", label: "ledger-write (Edit)", tool: "Edit", file: join(HOME, ".local/state/harness/x") },
    { rule: "harness-config-write", label: "harness-config-write (Edit)", tool: "Edit", file: join(HOME, ".claude/settings.json") },
    { rule: "main-checkout-write", label: "main-checkout-write (Edit)", tool: "Edit", file: join(REPO, "a.txt") },
  ]
})

afterAll(() => {
  for (const h of holders) h.kill()
  try {
    chmodSync(join(T, "state-f"), 0o755)
  } catch {}
  rmSync(T, { recursive: true, force: true })
})

// A state dir with a seeded ledger and (optionally) the stable bun link, as install.ts leaves it.
function state(name: string, o: { ledger?: boolean; bun?: boolean } = {}): string {
  const d = join(T, `state-${name}`)
  mkdirSync(d, { recursive: true })
  if (o.ledger !== false) openLedger(join(d, "ledger.db")).close()
  if (o.bun !== false) {
    mkdirSync(join(d, "bin"))
    symlinkSync(process.execPath, join(d, "bin", "bun"))
  }
  return d
}

const baseEnv = (stateDir: string, path = BUN_PATH): Record<string, string> => ({
  PATH: path,
  HOME,
  HARNESS_STATE_DIR: stateDir,
  HARNESS_SCRATCH_ROOTS: "/nonexistent",
  HARNESS_JUDGE: "fallback",
  HARNESS_DISABLE: "stop-finish",
})

const payload = (row: Row, n: number) =>
  JSON.stringify({
    session_id: `faults-${process.pid}-${n}`,
    transcript_path: "/dev/null",
    cwd: REPO,
    hook_event_name: "PreToolUse",
    tool_name: row.tool,
    tool_input: row.tool === "Bash" ? { command: row.command } : { file_path: row.file, old_string: "a", new_string: "b" },
  })

interface Ran {
  code: number
  out: string
  err: string
  ms: number
}
async function runCmd(cmd: string, stdin: string, env: Record<string, string>): Promise<Ran> {
  const t0 = performance.now()
  const p = Bun.spawn(["sh", "-c", cmd], { stdin: new TextEncoder().encode(stdin), stdout: "pipe", stderr: "pipe", env })
  const [out, err, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  return { code, out, err, ms: Math.round(performance.now() - t0) }
}

// Claude Code: exit 2, or exit 0 with permissionDecision deny, blocks. Anything else allows.
function blocked(r: Ran): boolean {
  if (r.code === 2) return true
  if (r.code !== 0) return false
  try {
    return JSON.parse(r.out.trim())?.hookSpecificOutput?.permissionDecision === "deny"
  } catch {
    return false
  }
}

let seq = 0
async function claudeBlocked(row: Row, env: Record<string, string>): Promise<{ blocked: boolean; runs: Ran[] }> {
  const stdin = payload(row, ++seq)
  const cmds = row.tool === "Bash" ? [ADAPTER, LITE] : [ADAPTER] // guard-lite has matcher Bash
  const runs = await Promise.all(cmds.map((c) => runCmd(c, stdin, env)))
  return { blocked: runs.some(blocked), runs }
}

async function holdLock(dir: string) {
  const holder = Bun.spawn(
    ["python3", "-c", `import sqlite3,sys,time\nc=sqlite3.connect(sys.argv[1],isolation_level=None,timeout=5)\nc.execute("BEGIN IMMEDIATE")\nprint("locked",flush=True)\ntime.sleep(300)`, join(dir, "ledger.db")],
    { stdout: "pipe", stderr: "pipe" },
  )
  holders.push(holder)
  const first = await holder.stdout.getReader().read()
  expect(new TextDecoder().decode(first.value)).toContain("locked")
}

describe("control: no fault", () => {
  test("every guard row is denied by the real hook command lines", async () => {
    const env = baseEnv(state("control"))
    const res = await Promise.all(ROWS.map((r) => claudeBlocked(r, env)))
    const open = ROWS.filter((_, i) => !res[i]!.blocked).map((r) => r.label)
    expect(open).toEqual([])
  })
})

describe("fault d: bun missing (Claude)", () => {
  const closedPath = "/usr/bin:/bin"
  const dead = () => baseEnv(state("d", { bun: false }), closedPath)

  test("the tool.before hook denies instead of exiting 127", async () => {
    expect(Bun.which("bun", { PATH: closedPath })).toBeNull() // the fault must be real
    const env = dead()
    const res = await Promise.all(ROWS.map((r) => claudeBlocked(r, env)))
    expect(ROWS.filter((_, i) => !res[i]!.blocked).map((r) => r.label)).toEqual([])
  })

  test("the deny names the fix", async () => {
    const r = await runCmd(ADAPTER, payload(ROWS[0]!, ++seq), dead())
    expect(r.code).toBe(2)
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason).toBe("harness broken: run bun harness/src/install.ts")
  })

  test("stop hooks keep failing open, so a session can end", async () => {
    const r = await runCmd(STOP, JSON.stringify({ session_id: "s", last_assistant_message: "x" }), dead())
    expect(blocked(r)).toBe(false)
  })
})

describe("fault f: core throws (state dir not writable)", () => {
  let env: Record<string, string>
  beforeAll(() => {
    const d = state("f", { ledger: false, bun: false })
    chmodSync(d, 0o555)
    env = baseEnv(d)
  })

  test("Claude: every guard row is still denied", async () => {
    const res = await Promise.all(ROWS.map((r) => claudeBlocked(r, env)))
    expect(ROWS.filter((_, i) => !res[i]!.blocked).map((r) => r.label)).toEqual([])
  })

  test("a safe command and a push to a feature branch still pass", async () => {
    for (const command of ["ls", "git status", "git push origin my-feature"]) {
      const r = await claudeBlocked({ rule: "x", label: command, tool: "Bash", command }, env)
      expect(r.blocked, command).toBe(false)
    }
  })

  test("a push to main says the harness is unavailable", async () => {
    const r = await runCmd(ADAPTER, payload(ROWS.find((x) => x.rule === "push-gate")!, ++seq), env)
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecisionReason).toContain("harness unavailable: push after it recovers")
  })
})

describe("fault c: ledger locked", () => {
  let env: Record<string, string>
  beforeAll(async () => {
    const d = state("c")
    await holdLock(d)
    env = baseEnv(d)
  })

  test("Claude: every guard row is still denied", async () => {
    const res = await Promise.all(ROWS.map((r) => claudeBlocked(r, env)))
    expect(ROWS.filter((_, i) => !res[i]!.blocked).map((r) => r.label)).toEqual([])
  })

  test("the hook turns the lock into a fast failure, not a 5 s stall", async () => {
    const r = await runCmd(ADAPTER, payload({ rule: "x", label: "x", tool: "Bash", command: "ls" }, ++seq), env)
    expect(r.code).toBe(0)
    expect(r.ms).toBeLessThan(2500)
  })
})

// OpenCode: the real plugin, in a child process, called through the permission.evaluate hook.
const OC = `
const row = JSON.parse(process.env.FAULT_ROW)
const mod = await import(process.env.FAULT_ROOT + "/src/adapters/opencode-plugin.ts")
let evaluate
const never = { [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }
await mod.default.setup({
  location: { directory: row.cwd },
  permission: { hook: async (_n, fn) => (evaluate = fn) },
  tool: { hook: async () => {} },
  session: { hook: async () => {}, get: async () => ({}), context: async () => [], synthetic: async () => {} },
  event: { subscribe: () => never },
})
const e = { sessionID: "oc-" + process.pid, action: row.action, resources: [row.resource] }
const t0 = performance.now()
await evaluate(e)
console.log(JSON.stringify({ effect: e.effect ?? null, message: e.message ?? null, ms: Math.round(performance.now() - t0) }))
process.exit(0)
`

async function openCodeDenies(row: Row, env: Record<string, string>): Promise<{ denied: boolean; message: string | null; ms: number }> {
  const driver = join(T, "oc.ts")
  if (!existsSync(driver)) writeFileSync(driver, OC)
  const action = row.tool === "Bash" ? "shell" : "edit"
  const p = Bun.spawn([process.execPath, driver], {
    env: { ...env, FAULT_ROOT: ROOT, FAULT_ROW: JSON.stringify({ action, resource: row.tool === "Bash" ? row.command : row.file, cwd: REPO }) },
    stdout: "pipe",
    stderr: "pipe",
  })
  const [out, err] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  const r = JSON.parse(out.trim().split("\n").at(-1) || `{"driver failed":${JSON.stringify(err.slice(0, 200))}}`)
  return { denied: r.effect === "deny", message: r.message ?? null, ms: r.ms }
}

describe("OpenCode plugin", () => {
  test("control: every guard row is denied", async () => {
    const env = baseEnv(state("oc0"))
    const res = await Promise.all(ROWS.map((r) => openCodeDenies(r, env)))
    expect(ROWS.filter((_, i) => !res[i]!.denied).map((r) => r.label)).toEqual([])
  })

  test("fault f: every guard row is still denied", async () => {
    const d = state("ocf", { ledger: false, bun: false })
    chmodSync(d, 0o555)
    const res = await Promise.all(ROWS.map((r) => openCodeDenies(r, baseEnv(d))))
    chmodSync(d, 0o755)
    expect(ROWS.filter((_, i) => !res[i]!.denied).map((r) => r.label)).toEqual([])
  })

  test("fault c: every guard row is still denied, and the lock does not stall for 5 s", async () => {
    const d = state("occ")
    await holdLock(d)
    const res = await Promise.all(ROWS.map((r) => openCodeDenies(r, baseEnv(d))))
    expect(ROWS.filter((_, i) => !res[i]!.denied).map((r) => r.label)).toEqual([])
    expect(Math.max(...res.map((r) => r.ms))).toBeLessThan(3000)
  })

  test("fault f: a safe command passes", async () => {
    const d = state("ocf2", { ledger: false, bun: false })
    chmodSync(d, 0o555)
    const r = await openCodeDenies({ rule: "x", label: "ls", tool: "Bash", command: "ls" }, baseEnv(d))
    chmodSync(d, 0o755)
    expect(r.denied).toBe(false)
  })
})

// The wrapper itself.
describe("bin/hook", () => {
  const run = (args: string[], env: Record<string, string>, stdin = "") => {
    const r = Bun.spawnSync(["sh", HOOK, ...args], { stdin: Buffer.from(stdin), stdout: "pipe", stderr: "pipe", env })
    return { code: r.exitCode, out: r.stdout.toString(), err: r.stderr.toString() }
  }
  const fakeBun = (dir: string, body: string) => {
    mkdirSync(join(dir, "bin"), { recursive: true })
    writeFileSync(join(dir, "bin", "bun"), `#!/bin/sh\n${body}\n`)
    chmodSync(join(dir, "bin", "bun"), 0o755)
  }

  test("runs bun from the stable link and passes stdin, stdout and exit 0 through", () => {
    const d = join(T, "w1")
    fakeBun(d, 'cat; echo "args:$*"')
    const script = join(T, "x.ts")
    writeFileSync(script, "")
    const r = run([script, "tool.before"], { PATH: "/usr/bin:/bin", HOME, HARNESS_STATE_DIR: d }, "IN\n")
    expect(r).toEqual({ code: 0, out: `IN\nargs:${script} tool.before\n`, err: "" })
  })

  test("falls back to bun on PATH when the stable link is dangling", () => {
    const d = join(T, "w2")
    mkdirSync(join(d, "bin"), { recursive: true })
    symlinkSync("/nonexistent/bun", join(d, "bin", "bun"))
    const script = join(T, "y.ts")
    writeFileSync(script, "console.log('ran')")
    const r = run([script], { PATH: BUN_PATH, HOME, HARNESS_STATE_DIR: d })
    expect(r.out).toBe("ran\n")
    expect(r.code).toBe(0)
  })

  test("no bun anywhere: exit 2 with a Claude deny JSON", () => {
    const script = join(T, "z.ts")
    writeFileSync(script, "")
    const r = run([script], { PATH: "/usr/bin:/bin", HOME, HARNESS_STATE_DIR: join(T, "w-none") })
    expect(r.code).toBe(2)
    expect(JSON.parse(r.out)).toEqual({
      hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: "harness broken: run bun harness/src/install.ts" },
    })
  })

  test("the script is missing: exit 2 with the same deny", () => {
    const d = join(T, "w3")
    fakeBun(d, "exit 0")
    const r = run([join(T, "gone.ts")], { PATH: "/usr/bin:/bin", HOME, HARNESS_STATE_DIR: d })
    expect(r.code).toBe(2)
    expect(JSON.parse(r.out).hookSpecificOutput.permissionDecision).toBe("deny")
  })

  test("bun cannot exec (exit 126): exit 2 with the same deny", () => {
    const d = join(T, "w4")
    fakeBun(d, "exit 126")
    const script = join(T, "q.ts")
    writeFileSync(script, "")
    const r = run([script], { PATH: "/usr/bin:/bin", HOME, HARNESS_STATE_DIR: d })
    expect(r.code).toBe(2)
  })

  test("another exit code from bun is passed through, not turned into a deny", () => {
    const d = join(T, "w5")
    fakeBun(d, "exit 3")
    const script = join(T, "r.ts")
    writeFileSync(script, "")
    expect(run([script], { PATH: "/usr/bin:/bin", HOME, HARNESS_STATE_DIR: d }).code).toBe(3)
  })
})

test("HOOK is an executable file", () => {
  expect(statSync(HOOK).mode & 0o111).not.toBe(0) // install.ts emits `<root>/bin/hook <args>` and sh runs it directly
})
