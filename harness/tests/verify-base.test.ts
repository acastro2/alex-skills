// Default base resolution for verify (origin/main -> origin/HEAD -> null) and the read-only wrapups MCP tool.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { TOOLS } from "../src/mcp/agent.ts"
import type { Bundle } from "../src/proof/bundle.ts"

const TMP_ROOT = "/tmp/opencode"
let dir: string
let db: Database

function g(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}

function writeAndCommit(repo: string, files: Record<string, string>, msg = "c"): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, f)), { recursive: true })
    writeFileSync(join(repo, f), text)
  }
  g(repo, "add", "-A")
  g(repo, "commit", "-q", "-m", msg)
  return g(repo, "rev-parse", "HEAD")
}

function initRepo(name: string, branch = "main"): string {
  const repo = join(dir, name)
  mkdirSync(repo, { recursive: true })
  g(repo, "init", "-q", "-b", branch)
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
  return repo
}

async function callTool<T>(name: string, args: Record<string, unknown>, session = "s_caller"): Promise<T> {
  const tool = TOOLS.find((t) => t.name === name)
  expect(tool).toBeDefined()
  return (await tool!.run(args, { db, session })) as T
}

beforeEach(() => {
  mkdirSync(TMP_ROOT, { recursive: true })
  dir = realpathSync(mkdtempSync(join(TMP_ROOT, "harness-verify-base-")))
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  db = openLedger()
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

describe("verify default base resolution", () => {
  test("MCP verify resolves merge-base against origin/main when no baseSha is given", async () => {
    const bare = join(dir, "origin-main.git")
    mkdirSync(bare, { recursive: true })
    g(bare, "init", "-q", "--bare", "-b", "main")

    const repo = initRepo("repo-main", "main")
    g(repo, "remote", "add", "origin", bare)
    const base = writeAndCommit(repo, { "app.ts": "export const x = 1\n", "tests/app.test.ts": "test 1\n" }, "base")
    g(repo, "push", "-q", "origin", "main")

    g(repo, "switch", "-q", "-c", "feat")
    const head = writeAndCommit(repo, { "app.ts": "export const x = 2\n", "tests/app.test.ts": "test 2\n" }, "feat")

    const b = await callTool<Bundle>("verify", { cwd: repo, commands: ["test -f app.ts"] })
    expect(b.verdict).toBe("green")
    expect(b.headSha).toBe(head)
    expect(b.did.base_sha).toBe(base)
    expect(b.did.diff_stat).toContain("app.ts")
    expect(b.did.diff_stat).toContain("tests/app.test.ts")
    expect(b.did.tests_changed).toEqual(["tests/app.test.ts"])
    expect(b.did.test_hashes["tests/app.test.ts"].base).not.toBe(b.did.test_hashes["tests/app.test.ts"].head)
  })

  test("falls back to origin/HEAD when origin/main does not exist", async () => {
    const bare = join(dir, "origin-trunk.git")
    mkdirSync(bare, { recursive: true })
    g(bare, "init", "-q", "--bare", "-b", "trunk")

    const repo = initRepo("repo-trunk", "trunk")
    g(repo, "remote", "add", "origin", bare)
    const base = writeAndCommit(repo, { "app.ts": "v1\n", "tests/a.test.ts": "t1\n" }, "base")
    g(repo, "push", "-q", "origin", "trunk")
    g(repo, "remote", "set-head", "origin", "trunk")

    g(repo, "switch", "-q", "-c", "feat")
    writeAndCommit(repo, { "app.ts": "v2\n", "tests/a.test.ts": "t2\n" }, "feat")

    const b = await callTool<Bundle>("verify", { cwd: repo, commands: ["test -f app.ts"] })
    expect(b.verdict).toBe("green")
    expect(b.did.base_sha).toBe(base)
    expect(b.did.diff_stat).toContain("app.ts")
    expect(b.did.tests_changed).toEqual(["tests/a.test.ts"])
  })

  test("keeps base_sha null and empty diff_stat when neither origin/main nor origin/HEAD exists", async () => {
    const repo = initRepo("repo-local", "main")
    writeAndCommit(repo, { "app.ts": "v1\n", "tests/a.test.ts": "t1\n" }, "base")
    writeAndCommit(repo, { "app.ts": "v2\n", "tests/a.test.ts": "t2\n" }, "second")

    const b = await callTool<Bundle>("verify", { cwd: repo, commands: ["test -f app.ts"] })
    expect(b.verdict).toBe("green")
    expect(b.did.base_sha).toBeNull()
    expect(b.did.diff_stat).toBe("")
    expect(b.did.tests_changed).toEqual([])
    expect(b.did.test_hashes).toEqual({})
  })
})

describe("wrapups MCP tool", () => {
  test("is read-only, returns newest session.wrapup rows scrubbed, and enforces days/limit/target_session", async () => {
    const tool = TOOLS.find((t) => t.name === "wrapups")
    expect(tool).toBeDefined()
    expect(tool!.annotations.readOnlyHint).toBe(true)
    expect(tool!.annotations.destructiveHint).toBe(false)

    const now = Date.now()
    const DAY = 86_400_000
    const secret = "ghp_" + "A".repeat(36)

    upsertSession(db, { id: "s_old", tool: "opencode", repo: "skills", cwd: "/repo" })
    upsertSession(db, { id: "s_a", tool: "opencode", repo: "skills", cwd: "/repo" })
    upsertSession(db, { id: "s_b", tool: "claude", repo: "skills", cwd: "/repo" })

    // Outside default 14-day window (25 days ago)
    append(db, {
      session_id: "s_old",
      event: "session.wrapup",
      time: now - 25 * DAY,
      data: {
        summary: "Older wrapup",
        shipped: [{ what: "Old PR", link: "https://github.com/org/repo/pull/1" }],
        proof: "ok",
        open: [],
        later: [],
      },
    })

    // Inside window: s_a first, then 22 rows for s_b so s_a is beyond default limit 20
    append(db, {
      session_id: "s_a",
      event: "session.wrapup",
      time: now - 2 * DAY,
      data: {
        summary: `Shipped auth with ${secret}`,
        shipped: [{ what: "PR 10", link: "https://github.com/org/repo/pull/10" }],
        proof: `curl passed without ${secret}`,
        open: [{ what: "monitor", owner: "Alex" }],
        later: ["cleanup"],
      },
    })
    for (let i = 1; i <= 22; i++) {
      append(db, {
        session_id: "s_b",
        event: "session.wrapup",
        time: now - DAY + i * 1000,
        data: {
          summary: `Wrapup ${i}`,
          shipped: [{ what: `Item ${i}`, link: `https://github.com/org/repo/pull/${100 + i}` }],
          proof: `check ${i} ok`,
          open: [],
          later: [],
        },
      })
    }

    // Default: days=14, limit=20, newest first
    const def = await callTool<{ days: number; rows: Record<string, any>[] }>("wrapups", {})
    expect(def.days).toBe(14)
    expect(def.rows).toHaveLength(20)
    expect(def.rows[0].summary).toBe("Wrapup 22")
    expect(def.rows[19].summary).toBe("Wrapup 3")

    // Filter by target_session finds s_a even though it is behind 22 newer rows, and scrubs secrets
    const onlyA = await callTool<{ rows: Record<string, any>[] }>("wrapups", { target_session: "s_a" })
    expect(onlyA.rows).toHaveLength(1)
    expect(onlyA.rows[0]).toMatchObject({
      session: "s_a",
      shipped: [{ what: "PR 10", link: "https://github.com/org/repo/pull/10" }],
      open: [{ what: "monitor", owner: "Alex" }],
      later: ["cleanup"],
    })
    expect(typeof onlyA.rows[0].time).toBe("number")
    expect(onlyA.rows[0].summary).not.toContain(secret)
    expect(onlyA.rows[0].summary).toContain("[redacted]")
    expect(onlyA.rows[0].proof).not.toContain(secret)

    // days=30 includes the 25-day-old row
    const wider = await callTool<{ days: number; rows: Record<string, any>[] }>("wrapups", { days: 30, target_session: "s_old" })
    expect(wider.days).toBe(30)
    expect(wider.rows).toHaveLength(1)
    expect(wider.rows[0].summary).toBe("Older wrapup")
  })
})
