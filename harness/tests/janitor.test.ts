// Janitor and cgroup cap (Alex 2026-11-30 / 2026-12-02): a test or build run using 60 s of CPU (or hung past
// 10 min wall) is killed and its agent is told once; sessions live under harness-agents/ with a machine budget
// and per-session 8 GiB / 4096 pids (no per-session cpu.max). The process table is injected so no test waits.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { upsertSession } from "../src/ledger/journal.ts"
import {
  MACHINE_CPU_MAX,
  MACHINE_MEMORY_MAX,
  MACHINE_PIDS_MAX,
  MEMORY_MAX,
  PARENT_GROUP,
  PIDS_MAX,
  SUBTREE_CONTROL,
  capSession,
  setAgentPid,
} from "../src/policies/cgroup.ts"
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
const CONTENDED = 9202
const HUNG = 9203
const OUTSIDE = 9400
// Orphan candidates, each with no live session above it.
const ORPHAN_SLOW = 9500
const ORPHAN_FAST = 9501
const ORPHAN_DEV = 9502
const ORPHAN_DEV_FAST = 9503
const GITMSG = 9600
const GITMSG2 = 9601
const HARNESS = 9700
const GEN = 9800
const MAKE = 9801
const AGES: Record<number, number> = {
  [ROOT]: 500,
  [SLOW]: 90,
  [FAST]: 30,
  [CONTENDED]: 120,
  [HUNG]: 600,
  [OUTSIDE]: 90,
  [ORPHAN_SLOW]: 900,
  [ORPHAN_FAST]: 30,
  [ORPHAN_DEV]: 1800,
  [ORPHAN_DEV_FAST]: 600,
  [GITMSG]: 900,
  [GITMSG2]: 900,
  [HARNESS]: 900,
  [GEN]: 900,
  [MAKE]: 90,
}
const CPUS: Record<number, number> = {
  [CONTENDED]: 20,
  [HUNG]: 2,
}
const VITEST = "node /repo/node_modules/.bin/vitest run"
const NODEMON = "node /repo/node_modules/.bin/nodemon server.js"
const CMDS: Record<number, string> = {
  [SLOW]: VITEST,
  [FAST]: VITEST,
  [CONTENDED]: VITEST,
  [HUNG]: VITEST,
  [OUTSIDE]: VITEST,
  [ORPHAN_SLOW]: VITEST,
  [ORPHAN_FAST]: VITEST,
  [ORPHAN_DEV]: NODEMON,
  [ORPHAN_DEV_FAST]: NODEMON,
  [GITMSG]: `zsh -c 'git add -A && git commit -q --amend -m "fix(registry): regenerate vitest fixtures"'`,
  // /proc joins argv with spaces, so a quoted message loses its quotes: a bare `&& vitest` here is message text.
  [GITMSG2]: "zsh -c cd /repo && git commit -q --amend -m fix && vitest run",
  [HARNESS]: "bun /home/u/.agents/skills/harness/src/eval/replay.ts diff",
  [GEN]: "node /repo/scripts/canon-generate.mjs",
  [MAKE]: "make build",
}
const sample = (pid: number, ppid: number): Sample => ({ pid, ppid, rssKb: 0, cpu: 0, ageS: AGES[pid] ?? 0, comm: pid === ROOT ? "claude" : "node" })
const tree = (): Sample[] => [sample(ROOT, 1), sample(SLOW, ROOT), sample(FAST, ROOT), sample(OUTSIDE, 1)]
// The same table plus orphan candidates, who have pid 1 above them.
const withOrphans = (...pids: number[]): Sample[] => [...tree(), ...pids.map((p) => sample(p, 1))]
// A live root with only a fast run in it, plus orphans: so a test isolates the orphan kill and its (non-)announcement.
const lonely = (...pids: number[]): Sample[] => [sample(ROOT, 1), sample(FAST, ROOT), ...pids.map((p) => sample(p, 1))]
// Children of the live root: the matcher must still refuse a runner word that is only a git message.
const under = (...pids: number[]): Sample[] => [...tree(), ...pids.map((p) => sample(p, ROOT))]

// Run the janitor against the fake table; return the pids it signalled.
async function run(now = Date.now(), all: Sample[] = tree()): Promise<number[]> {
  const signalled: number[] = []
  await janitorTick(db, now, {
    all,
    ageS: (pid) => AGES[pid] ?? null,
    cpuS: (pid) => CPUS[pid] ?? AGES[pid] ?? null,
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

test("an orphaned test run past 10 min is killed with reason orphan and never told to a session", async () => {
  const now = Date.now()
  const killed = await run(now, lonely(ORPHAN_SLOW))
  expect(killed).toContain(ORPHAN_SLOW)
  const row = killedRows().find((r) => JSON.parse(r.data_json).pid === ORPHAN_SLOW)!
  expect(row.session_id).toBeNull()
  expect(JSON.parse(row.data_json).reason).toBe("orphan")
  expect(killedLine(db, "s1", now)).toBeNull() // an orphan has no session to tell
})

test("a 30 s orphan is left alone", async () => {
  expect(await run(Date.now(), withOrphans(ORPHAN_FAST))).not.toContain(ORPHAN_FAST)
})

test("an orphaned dev server is killed after 30 min, not at 10", async () => {
  const killed = await run(Date.now(), withOrphans(ORPHAN_DEV))
  expect(killed).toContain(ORPHAN_DEV)
  expect(await run(Date.now(), withOrphans(ORPHAN_DEV_FAST))).not.toContain(ORPHAN_DEV_FAST)
})

test("a git commit line that names vitest is never matched, and the harness's own replay is never killed", async () => {
  // GITMSG and GITMSG2 are children of the live root, so the OLD matcher would kill them (age 900 s); the new one must not.
  const killed = await run(Date.now(), [...under(GITMSG, GITMSG2), sample(HARNESS, 1)])
  expect(killed).not.toContain(GITMSG)
  expect(killed).not.toContain(GITMSG2)
  expect(killed).not.toContain(HARNESS)
})

test("an orphan generator 15 min old is killed as kind generator; an orphan `make build` at 90 s is not", async () => {
  const killed = await run(Date.now(), lonely(GEN, MAKE))
  expect(killed).toContain(GEN)
  expect(killed).not.toContain(MAKE)
  const d = JSON.parse(killedRows().find((r) => JSON.parse(r.data_json).pid === GEN)!.data_json)
  expect([d.reason, d.kind]).toEqual(["orphan", "generator"])
})

test("a contended run (120 s wall, 20 s CPU) survives, while a hung run (10 min wall, 2 s CPU) is killed", async () => {
  const now = Date.now()
  const killed = await run(now, [sample(ROOT, 1), sample(CONTENDED, ROOT), sample(HUNG, ROOT)])
  expect(killed).not.toContain(CONTENDED)
  expect(killed).toContain(HUNG)
  const d = JSON.parse(killedRows()[0]!.data_json)
  expect([d.pid, d.cpu, d.age, d.trigger]).toEqual([HUNG, 2, 600, "wall"])
  expect(killedLine(db, "s1", now)).toContain("ran 10 min")
})

test("the cgroup cap writes the expected limits where a session tree is placed", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-cgroup-"))
  try {
    const pid = process.pid
    const r = capSession(pid, root)
    expect(r.ok).toBe(true)
    const parent = join(root, PARENT_GROUP)
    expect(readFileSync(join(parent, "cgroup.subtree_control"), "utf8")).toBe(SUBTREE_CONTROL)
    expect(readFileSync(join(parent, "cpu.max"), "utf8")).toBe(MACHINE_CPU_MAX)
    expect(readFileSync(join(parent, "memory.max"), "utf8")).toBe(MACHINE_MEMORY_MAX)
    expect(readFileSync(join(parent, "pids.max"), "utf8")).toBe(MACHINE_PIDS_MAX)
    const at = join(parent, `harness-${pid}`)
    expect(existsSync(join(at, "cpu.max"))).toBe(false)
    expect(readFileSync(join(at, "memory.max"), "utf8")).toBe(MEMORY_MAX)
    expect(readFileSync(join(at, "pids.max"), "utf8")).toBe(PIDS_MAX)
    expect(readFileSync(join(at, "cgroup.procs"), "utf8")).toBe(String(pid))
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})

test("moving a session out of the old flat group also moves the children left there (opencode-pty, seen live 2026-12-02)", () => {
  const root = mkdtempSync(join(tmpdir(), "harness-cgroup-"))
  try {
    const pid = 424242
    const flat = join(root, `harness-${pid}`)
    mkdirSync(flat, { recursive: true })
    writeFileSync(join(flat, "cgroup.procs"), "777\n")
    expect(capSession(pid, root).ok).toBe(true)
    // A real cgroup.procs takes one pid per write; this plain file keeps the last one, the child.
    expect(readFileSync(join(root, PARENT_GROUP, `harness-${pid}`, "cgroup.procs"), "utf8")).toBe("777")
  } finally {
    rmSync(root, { recursive: true, force: true })
  }
})
