// Janitor and cgroup cap (Alex 2026-11-30): a test or build run older than 60 s is killed and its agent is
// told once; an agent session's tree is capped at 2 cores, 6 GiB and 512 pids. The process table is injected so
// no test spawns or waits for a real 90 s process.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { upsertSession } from "../src/ledger/journal.ts"
import { CPU_MAX, MEMORY_MAX, PIDS_MAX, capSession, setAgentPid } from "../src/policies/cgroup.ts"
import { janitorTick, killedLine } from "../src/policies/janitor.ts"
import type { Sample } from "../src/policies/resources.ts"

let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-janitor-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  upsertSession(db, { id: "s1", tool: "claude", cwd: "/tmp" })
  setAgentPid(db, "s1", ROOT)
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  delete process.env.HARNESS_CGROUP_ROOT
  rmSync(dir, { recursive: true, force: true })
})

// A fake process tree: the claude session root, a 90 s vitest, a 30 s vitest, and a vitest outside it.
const ROOT = 9100
const SLOW = 9200
const FAST = 9201
const OUTSIDE = 9400
const AGES: Record<number, number> = { [ROOT]: 500, [SLOW]: 90, [FAST]: 30, [OUTSIDE]: 90 }
const CMDS: Record<number, string> = {
  [SLOW]: "node /repo/node_modules/.bin/vitest run",
  [FAST]: "node /repo/node_modules/.bin/vitest run",
  [OUTSIDE]: "node /repo/node_modules/.bin/vitest run",
}
const sample = (pid: number, ppid: number): Sample => ({ pid, ppid, rssKb: 0, cpu: 0, ageS: AGES[pid] ?? 0, comm: pid === ROOT ? "claude" : "node" })
const tree = (): Sample[] => [sample(ROOT, 1), sample(SLOW, ROOT), sample(FAST, ROOT), sample(OUTSIDE, 1)]

// Run the janitor against the fake table; return the pids it signalled.
async function run(now = Date.now()): Promise<number[]> {
  const signalled: number[] = []
  await janitorTick(db, now, {
    all: tree(),
    ageS: (pid) => AGES[pid] ?? null,
    cmd: (pid) => CMDS[pid] ?? "",
    signal: (pid) => signalled.push(pid),
    escalateMs: 0,
  })
  return signalled
}

const killedRows = () => db.query("select session_id, data_json from journal where event = 'heavy.killed'").all() as { session_id: string | null; data_json: string }[]

test("a test run older than 60 s in a session tree is killed and journaled", async () => {
  const killed = await run()
  expect(killed).toContain(SLOW)
  const rows = killedRows()
  expect(rows.length).toBe(1)
  expect(rows[0]!.session_id).toBe("s1")
  expect(JSON.parse(rows[0]!.data_json).pid).toBe(SLOW)
})

test("a run of 30 s is left alone", async () => {
  expect(await run()).not.toContain(FAST)
})

test("a run outside every session tree is never killed", async () => {
  expect(await run()).not.toContain(OUTSIDE)
})

test("the kill is told once on the next prompt, then not again", async () => {
  const now = Date.now()
  await run(now)
  const line = killedLine(db, "s1", now)
  expect(line).toContain("node /repo/node_modules/.bin/vitest run")
  expect(line).toContain("90 s")
  expect(killedLine(db, "s1", now)).toBeNull()
})

test("the cgroup cap writes the expected limits where a session tree is placed", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-cgroup-"))
  try {
    const pid = process.pid
    const r = capSession(pid, root)
    expect(r.ok).toBe(true)
    const at = join(root, `harness-${pid}`)
    expect(readFileSync(join(at, "cpu.max"), "utf8")).toBe(CPU_MAX)
    expect(readFileSync(join(at, "memory.max"), "utf8")).toBe(MEMORY_MAX)
    expect(readFileSync(join(at, "pids.max"), "utf8")).toBe(PIDS_MAX)
    expect(readFileSync(join(at, "cgroup.procs"), "utf8")).toBe(String(pid))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
