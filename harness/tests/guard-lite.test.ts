import { afterAll, describe, expect, test } from "bun:test"
import { join } from "node:path"

const root = join(import.meta.dir, "..")

function run(command: string) {
  const r = Bun.spawnSync([process.execPath, "guard-lite.ts"], {
    cwd: root,
    stdin: Buffer.from(JSON.stringify({ tool_name: "Bash", tool_input: { command }, cwd: "/tmp" })),
    stdout: "pipe",
    stderr: "pipe",
  })
  return { code: r.exitCode, out: r.stdout.toString() }
}

test("denies a recursive delete outside the allowlist", () => {
  const r = run("rm -rf /home/x/repo")
  expect(r.code).toBe(0)
  expect(JSON.parse(r.out)).toEqual({
    hookSpecificOutput: {
      hookEventName: "PreToolUse",
      permissionDecision: "deny",
      permissionDecisionReason: "Recursive delete outside the allowlist, or of a path the harness cannot see (a $VAR or $(...)). Write the literal path, or ask Alex.",
    },
  })
})

test("prints nothing for ls", () => {
  const r = run("ls")
  expect(r.code).toBe(0)
  expect(r.out).toBe("")
})

// Fail closed: guard-lite also enforces the pure checks, so a broken core cannot open them (docs/specs/harness-safety.md).
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { openLedger } from "../src/ledger/db.ts"
import { seed, setMode } from "../src/ledger/registry.ts"

function lite(tool: string, input: Record<string, unknown>, env: Record<string, string>, cwd = "/tmp") {
  const r = Bun.spawnSync([process.execPath, "guard-lite.ts"], {
    cwd: root,
    stdin: Buffer.from(JSON.stringify({ tool_name: tool, tool_input: input, cwd })),
    stdout: "pipe",
    stderr: "pipe",
    env: { ...process.env, HARNESS_JUDGE: "fallback", ...env },
  })
  const out = r.stdout.toString()
  return { code: r.exitCode, rule: out ? (JSON.parse(out).hookSpecificOutput.permissionDecisionReason as string) : null }
}

describe("pure checks with no ledger", () => {
  const w = mkdtempSync(join(tmpdir(), "harness-lite-"))
  const home = join(w, "home")
  mkdirSync(home)
  const env = { HOME: home, HARNESS_STATE_DIR: join(w, "no-ledger"), HARNESS_SCRATCH_ROOTS: "/nonexistent" }
  const repo = join(w, "repo")
  mkdirSync(repo)
  for (const c of [["init", "-q", "-b", "main"], ["config", "user.email", "f@f"], ["config", "user.name", "f"], ["commit", "--allow-empty", "-q", "-m", "i"]])
    Bun.spawnSync(["git", ...c], { cwd: repo })
  afterAll(() => rmSync(w, { recursive: true, force: true }))

  for (const [rule, command] of [
    ["ledger-write", "echo hi > ~/.local/state/harness/ledger.db"],
    ["harness-self", "harness off"],
    ["harness-config-write", "sed -i s/a/b/ ~/.claude/settings.json"],
    ["page-port", "curl -s http://localhost:4317/api/state"],
  ] as const)
    test(`${rule} is denied`, () => {
      const r = lite("Bash", { command }, env)
      expect(r.code).toBe(0)
      expect(r.rule).toBeTruthy()
    })

  test("main-checkout-write: a git commit in a main checkout is denied, in a scratch dir it is not", () => {
    expect(lite("Bash", { command: "git commit --allow-empty -m x" }, env, repo).rule).toContain("worktree_new")
    expect(lite("Bash", { command: "git commit --allow-empty -m x" }, { ...env, HARNESS_SCRATCH_ROOTS: w }, repo).rule).toBeNull()
  })

  test("an edit of settings.json, or a file in the main checkout, is denied", () => {
    expect(lite("Edit", { file_path: join(home, ".claude/settings.json") }, env).rule).toBeTruthy()
    expect(lite("Write", { file_path: join(repo, "a.txt") }, env, repo).rule).toContain("worktree_new")
  })

  test("a safe command and a read-only look at the page tool pass", () => {
    expect(lite("Bash", { command: "ls" }, env).rule).toBeNull()
    expect(lite("Read", { file_path: join(repo, "a.txt") }, env, repo).rule).toBeNull()
  })

  test("the pure checks do not decide a push: that needs the ledger", () => {
    expect(lite("Bash", { command: "git push origin main" }, env, repo).rule).toBeNull()
  })
})

// The ledger still rules when it can be read: the kill switch and an advise mode are Alex's, so guard-lite follows them.
describe("pure checks follow the ledger when it is readable", () => {
  const w = mkdtempSync(join(tmpdir(), "harness-lite-modes-"))
  const stateDir = join(w, "state")
  const env = { HOME: join(w, "home"), HARNESS_STATE_DIR: stateDir }
  afterAll(() => rmSync(w, { recursive: true, force: true }))

  test("a rule set to advise, or the kill switch, lets the call pass; enforce denies", () => {
    process.env.HARNESS_STATE_DIR = stateDir
    const db = openLedger()
    seed(db)
    const page = { command: "curl -s http://localhost:4317/api/state" }
    expect(lite("Bash", page, env).rule).toBeTruthy()
    setMode(db, "page-port", "advise")
    expect(lite("Bash", page, env).rule).toBeNull()
    setMode(db, "page-port", "enforce")
    expect(lite("Bash", { command: "harness off" }, env).rule).toBeTruthy()
    db.query("insert into schema_meta(key, value) values('harness_off', '1') on conflict(key) do update set value = excluded.value").run()
    expect(lite("Bash", { command: "harness off" }, env).rule).toBeNull()
    expect(lite("Bash", { command: "rm -rf /home/x/repo" }, env).rule).toBeTruthy() // the destructive rules never switch off here
    db.close()
    delete process.env.HARNESS_STATE_DIR
  })
})
