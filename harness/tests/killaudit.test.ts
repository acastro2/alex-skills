// Kill audit (postmortem 2026-11-28, T4 in docs/specs/harness-safety.md): every kill is journaled before the
// signal, with the process's identity and its ancestry, and a kill outside the session's agent tree shows up
// in integrity() as a violation. The processes here are real; the hand-written rows are the shapes the
// incident produced (agent = systemd --user).
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { integrity } from "../src/ledger/integrity.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { auditKills } from "../src/ledger/killaudit.ts"
import { endSessionProcesses } from "../src/policies/processes.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string
let db: Database
const spawned: { kill: () => void }[] = []

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-killaudit-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  upsertSession(db, { id: "s1", tool: "claude" })
})

afterEach(() => {
  for (const p of spawned.splice(0)) p.kill()
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  delete process.env.HARNESS_AGENT_PID
  rmSync(dir, { recursive: true, force: true })
})

const ev = (over: Partial<HarnessEvent>): HarnessEvent => ({ v: 1, event: "tool.after", tool: "claude", session: "s1", parentSession: null, cwd: "/tmp", time: Date.now(), ...over })
const killRows = () => (db.query("select seq, data_json from journal where event = 'process.killed' order by seq").all() as { seq: number; data_json: string }[]).map((r) => ({ seq: r.seq, ...JSON.parse(r.data_json) }))

// Rows as the killer writes them. `over` replaces any field.
const killRow = (over: Record<string, unknown>) =>
  append(db, {
    session_id: "s1",
    event: "process.killed",
    data: { pid: 5000, comm: "sleep", cmdHash: "abc", startMs: 1_000_000, ancestry: [[4000, "claude"], [1, "systemd"]], session: "s1", agent: 4000, via: "sweep", signal: "SIGTERM", ...over },
  })

test("T4: a sweep kill whose ancestry does not hold the agent pid is a violation", () => {
  killRow({ ancestry: [[916, "systemd"], [1, "systemd"]], agent: 4000 }) // the victim hangs below systemd --user, not below the agent
  const r = auditKills(db)
  expect(r.ok).toBe(false)
  expect(r.violations).toHaveLength(1)
  expect(r.violations[0]).toMatchObject({ pid: 5000, session: "s1" })
})

test("T4: the incident shape is a violation: the agent pid is systemd --user", () => {
  killRow({ agent: 916, ancestry: [[916, "systemd"], [1, "systemd"]] }) // 916 is in the ancestry, but it is not an agent
  expect(auditKills(db).ok).toBe(false)
})

test("T4: a sweep kill with no agent recorded is a violation", () => {
  killRow({ agent: 0 })
  expect(auditKills(db).ok).toBe(false)
})

test("T4: a registered process whose start time differs from the registration is a violation", () => {
  append(db, { session_id: "s1", event: "process.registered", data: { pid: 5000, port: null, cmdHash: "abc", startMs: 1_000_000 } })
  killRow({ via: "session.end", startMs: 1_000_000 + 60_000 }) // another process now owns pid 5000
  expect(auditKills(db).ok).toBe(false)
  expect(auditKills(db).violations[0]!.reason).toMatch(/start/)
})

test("T4: a registered process killed with its registered start time is clean, even when it left the agent tree", () => {
  append(db, { session_id: "s1", event: "process.registered", data: { pid: 5000, port: null, cmdHash: "abc", startMs: 1_000_000 } })
  killRow({ via: "session.end", startMs: 1_000_400, agent: 0, ancestry: [[1, "systemd"]] }) // a setsid'd server sits below init
  expect(auditKills(db)).toEqual({ ok: true, violations: [] })
})

test("T4: integrity() reports the violations and is not ok", () => {
  killRow({ ancestry: [[1, "systemd"]] })
  const r = integrity(db)
  expect(r.ok).toBe(false)
  expect(r.killViolations).toHaveLength(1)
})

test("T4: a normal sweep kill is journaled with its identity and ancestry, and is not a violation", async () => {
  const agent = Bun.spawn(["sh", "-c", "sleep 300 & exec sleep 301"], { stdio: ["ignore", "ignore", "ignore"] })
  spawned.push({ kill: () => agent.kill("SIGKILL") })
  await Bun.sleep(300)
  const kid = Number(Bun.spawnSync(["pgrep", "-P", String(agent.pid)], { stdout: "pipe" }).stdout.toString().trim())
  expect(kid).toBeGreaterThan(1)
  process.env.HARNESS_AGENT_PID = String(agent.pid)

  const killed = await endSessionProcesses(db, "s1", Date.now())
  expect(killed).toEqual([kid])

  const rows = killRows()
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ pid: kid, comm: "sleep", via: "sweep", session: "s1", agent: agent.pid, signal: "SIGTERM" })
  expect(rows[0].cmdHash).toMatch(/^[0-9a-f]{16}$/)
  expect(rows[0].startMs).toBeGreaterThan(0)
  expect(rows[0].ancestry[0]).toEqual([agent.pid, "sleep"]) // [pid, comm], parent first
  expect(rows[0].ancestry.at(-1)![0]).toBe(1) // up to pid 1
  expect(auditKills(db)).toEqual({ ok: true, violations: [] })
  expect(agent.killed || Bun.spawnSync(["ps", "-o", "stat=", "-p", String(agent.pid)], { stdout: "pipe" }).stdout.toString().trim() !== "").toBe(true) // the agent itself lives
})

test("T4: a registered kill is journaled with its identity, and is not a violation", async () => {
  const p = Bun.spawn(["sleep", "300"], { stdio: ["ignore", "ignore", "ignore"] })
  spawned.push({ kill: () => p.kill("SIGKILL") })
  await decide(ev({ toolName: "shell", input: { command: "sleep 300 & echo PID: $!", cwd: "/tmp" }, output: `PID: ${p.pid}` }))

  await endSessionProcesses(db, "s1", Date.now(), false)

  const rows = killRows()
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ pid: p.pid, comm: "sleep", via: "session.end", session: "s1", signal: "SIGTERM" })
  expect(rows[0].ancestry[0]).toEqual([process.pid, expect.any(String)])
  expect(auditKills(db)).toEqual({ ok: true, violations: [] })
})

// The hook can be the thing that dies: a process killed at session.end may be the hook's own ancestor. The row must be
// durable before the signal, so the child below registers itself, ends its own session, and dies in the kill call.
test("T4: the kill row exists even when the killer dies right after the signal", async () => {
  const script = `
    import { createHash } from "node:crypto"
    import { openLedger } from ${JSON.stringify(join(import.meta.dir, "../src/ledger/db.ts"))}
    import { append, upsertSession } from ${JSON.stringify(join(import.meta.dir, "../src/ledger/journal.ts"))}
    import { endSessionProcesses, procInfo } from ${JSON.stringify(join(import.meta.dir, "../src/policies/processes.ts"))}
    const db = openLedger()
    upsertSession(db, { id: "dies", tool: "claude" })
    const me = procInfo(process.pid)
    const h = createHash("sha256").update(me.cmd).digest("hex").slice(0, 16)
    db.query("insert into processes(session_id, pid, command, port, keep, started_at) values('dies', ?, 'self', null, 0, ?)").run(process.pid, me.startMs)
    append(db, { session_id: "dies", event: "process.registered", data: { pid: process.pid, port: null, cmdHash: h, startMs: me.startMs } })
    await endSessionProcesses(db, "dies", Date.now(), false)
    process.exit(3) // reached only when the SIGTERM did not kill us
  `
  const child = Bun.spawn([process.execPath, "-e", script], { cwd: join(import.meta.dir, ".."), env: { ...process.env, HARNESS_STATE_DIR: dir }, stdout: "pipe", stderr: "pipe" })
  spawned.push({ kill: () => child.kill("SIGKILL") })
  const code = await child.exited
  expect({ code, signal: child.signalCode, err: await new Response(child.stderr).text() }).toMatchObject({ signal: "SIGTERM" })

  const rows = (db.query("select data_json from journal where event = 'process.killed' and session_id = 'dies'").all() as { data_json: string }[]).map((r) => JSON.parse(r.data_json))
  expect(rows).toHaveLength(1)
  expect(rows[0]).toMatchObject({ pid: child.pid, signal: "SIGTERM", via: "session.end" })
})
