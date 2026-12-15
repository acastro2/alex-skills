// Rule: a bugfix must carry a reproducer. When the worker's route says bugfix, verify also runs the
// contract acceptance commands on the recorded base commit. A green verdict needs at least one real
// base failure (exit != 0 and not an infra failure), so a command that already passed on base proves nothing.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { upsertSession } from "../src/ledger/journal.ts"
import { recordWorker } from "../src/policies/worker.ts"
import { runVerify } from "../src/proof/run-verify.ts"
import { verify } from "../src/proof/verify.ts"

let dir: string
let repo: string
let db: Database

function g(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}

function commit(files: Record<string, string>, msg = "c"): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, f)), { recursive: true })
    writeFileSync(join(repo, f), text)
  }
  g(repo, "add", "-A")
  g(repo, "commit", "-q", "-m", msg)
  return g(repo, "rev-parse", "HEAD")
}

const ver = (o: Partial<Parameters<typeof verify>[1]> & { commands: string[] }) => verify(db, { session: "s1", cwd: repo, ...o })

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-reproducer-")))
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  db = openLedger()
  repo = join(dir, "repo")
  mkdirSync(repo)
  g(repo, "init", "-q", "-b", "main")
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

describe("bugfix reproducer gate", () => {
  test("R1: given a bugfix whose acceptance fails on base and passes on head, when verify runs, then it is green and records the base failure", async () => {
    const base = commit({ "code.txt": "old\n" })
    commit({ "code.txt": "new\n" }, "fix")
    const b = await ver({ commands: ["grep -q new code.txt"], baseSha: base, taskKind: "bugfix" })
    expect(b.verdict).toBe("green")
    expect(b.did.reproducer).toBe(true)
    expect(b.did.base_reruns.map((r: { exit: number }) => r.exit)).toEqual([1])
  })

  test("R2: given a bugfix whose acceptance already passes on base, when verify runs, then it is partial with no reproducer", async () => {
    const base = commit({ "code.txt": "keep\nold\n" })
    commit({ "code.txt": "keep\nnew\n" }, "fix")
    const b = await ver({ commands: ["grep -q keep code.txt"], baseSha: base, taskKind: "bugfix" })
    expect(b.verdict).toBe("partial")
    expect(b.verified.reason).toContain("no reproducer")
    expect(b.did.reproducer).toBe(false)
    expect(b.did.base_reruns.map((r: { exit: number }) => r.exit)).toEqual([0])
  })

  test("R3: given a feature task whose acceptance passes on base, when verify runs, then it stays green and runs no base check", async () => {
    const base = commit({ "code.txt": "keep\n" })
    commit({ "code.txt": "keep\nmore\n" }, "feat")
    const b = await ver({ commands: ["grep -q keep code.txt"], baseSha: base, taskKind: "feature" })
    expect(b.verdict).toBe("green")
    expect(b.did.base_reruns).toBeUndefined()
  })

  test("R4: given head acceptance already fails, when verify runs on a bugfix, then it is red and runs no base check", async () => {
    const base = commit({ "code.txt": "old\n" })
    commit({ "code.txt": "new\n" }, "fix")
    const b = await ver({ commands: ["grep -q absent code.txt"], baseSha: base, taskKind: "bugfix" })
    expect(b.verdict).toBe("red")
    expect(b.did.base_reruns).toBeUndefined()
  })

  test("R5: given a bugfix route on the worker, when runVerify runs, then task_kind reaches verify and a passing-on-base acceptance is partial", async () => {
    commit({ "code.txt": "keep\nold\n" })
    upsertSession(db, { id: "s_parent", tool: "opencode", cwd: repo })
    const prompt = [
      "OBJECTIVE: fix bug",
      `WORKTREE: ${repo}`,
      "ROUTE: L4 bugfix",
      "ACCEPTANCE:",
      "- `grep -q keep code.txt`",
    ].join("\n")
    recordWorker({
      db,
      turn: 1,
      ev: {
        v: 1,
        event: "tool.before",
        tool: "opencode",
        session: "s_parent",
        cwd: repo,
        time: Date.now(),
        toolName: "subagent",
        input: { agent: "general", model: "cursor/gemini-4-neon#Medium", prompt, cwd: repo },
      },
    } as Parameters<typeof recordWorker>[0])
    commit({ "code.txt": "keep\nnew\n" }, "fix")
    const w = db.query("select id from workers where parent_session_id = 's_parent'").get() as { id: string }
    await runVerify(db, w.id, repo)
    const row = db.query("select verdict from bundles where worker_id = ?").get(w.id) as { verdict: string }
    expect(row.verdict).toBe("partial")
  })
})
