import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { ulid } from "../src/ledger/ulid.ts"
import { TOOLS } from "../src/mcp/agent.ts"
import { objectiveLine } from "../src/policies/objective.ts"
import type { HarnessEvent } from "../src/types.ts"

const WRAPUP_NUDGE_MSG =
  "[stop-finish] You finished real work. Call wrap_up with a summary, what shipped (with links), the proof, and anything open, then start your final reply with its overview (first line: 🏁 WRAPPED UP)."

let dir: string
let db: Database
const spawnedPids: number[] = []

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-wrap-up-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  process.env.HARNESS_DISABLE = "stop-links" // this file tests stop-finish and wrap_up; stop-links has its own probe
  closeCore()
  db = openLedger()
})

afterEach(() => {
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  delete process.env.HARNESS_JEV_MCP
  rmSync(dir, { recursive: true, force: true })
})

const ev = (over: Partial<HarnessEvent> & { agentId?: string }): HarnessEvent =>
  ({
    v: 1,
    event: "stop",
    tool: "opencode",
    session: "s_root",
    parentSession: null,
    cwd: "/tmp/opencode",
    time: Date.now(),
    ...over,
  }) as HarnessEvent

async function callWrapUp(session: string, args: Record<string, unknown>): Promise<{ ok: boolean; overview?: string; message?: string }> {
  const tool = TOOLS.find((t) => t.name === "wrap_up")
  expect(tool).toBeDefined()
  return (await tool!.run(args, { db, session })) as { ok: boolean; overview?: string; message?: string }
}

const baseArgs = () => ({
  summary: "Shipped wrap_up tool and stop-finish wrap-up nudge",
  shipped: [
    { what: "wrap_up MCP tool", link: "https://github.com/org/repo/pull/42" },
    { what: "Local commit on feat-wrap-up", no_link_reason: "local commit only, not pushed" },
  ],
  proof: "bun test tests/wrap-up.test.ts -> all pass",
  open: [] as { what: string; owner: string }[],
  later: [] as string[],
})

test("refuses wrap_up for a worker/child session and for an in-flight Claude agent_id", async () => {
  await decide(ev({ event: "prompt", session: "s_root", prompt: "start" }))
  upsertSession(db, { id: "s_child", tool: "opencode", parent_session_id: "s_root" })

  const childRes = await callWrapUp("s_child", baseArgs())
  expect(childRes.ok).toBe(false)
  expect(childRes.message).toMatch(/root session/i)

  // Worker listed only in workers table is also refused.
  upsertSession(db, { id: "s_worker_row", tool: "opencode" })
  db.query("insert into workers(id, parent_session_id, worker_session_id) values(?, ?, ?)").run(ulid(), "s_root", "s_worker_row")
  const workerRes = await callWrapUp("s_worker_row", baseArgs())
  expect(workerRes.ok).toBe(false)
  expect(workerRes.message).toMatch(/root session/i)

  // Claude subagent shares parent's session_id and carries agent_id on tool.before.
  await decide(
    ev({
      tool: "claude",
      event: "tool.before",
      session: "s_root",
      toolName: "mcp:harness:wrap_up",
      input: { session: "s_root" },
      agentId: "agent-sub-7",
    }),
  )
  const claudeSubRes = await callWrapUp("s_root", baseArgs())
  expect(claudeSubRes.ok).toBe(false)
  expect(claudeSubRes.message).toContain("agent-sub-7")

  const rows = db.query("select 1 from journal where event = 'session.wrapup'").all()
  expect(rows).toHaveLength(0)
})

test("refuses wrap_up while live worker or unkept process exists, allows kept process and appends it to open", async () => {
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_root", prompt: "go", time: now }))

  // Live worker row blocks wrap_up and is named in the refusal.
  upsertSession(db, { id: "w_live_1", tool: "opencode", parent_session_id: "s_root" })
  db.query("insert into workers(id, parent_session_id, worker_session_id, last_active_at, last_active_event) values(?, ?, ?, ?, ?)").run(
    ulid(now),
    "s_root",
    "w_live_1",
    now,
    "tool.before",
  )

  const liveWorkerRes = await callWrapUp("s_root", baseArgs())
  expect(liveWorkerRes.ok).toBe(false)
  expect(liveWorkerRes.message).toContain("w_live_1")

  // Stop the worker, but start a real unkept process -> still refused and names PID.
  db.query("update workers set last_active_event = 'stop' where worker_session_id = ?").run("w_live_1")
  const proc = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  spawnedPids.push(proc.pid)
  db.query("insert into processes(session_id, pid, command, port, keep, started_at) values(?, ?, ?, ?, 0, ?)").run(
    "s_root",
    proc.pid,
    "bun run dev",
    4321,
    now,
  )

  const unkeptRes = await callWrapUp("s_root", baseArgs())
  expect(unkeptRes.ok).toBe(false)
  expect(unkeptRes.message).toContain(String(proc.pid))
  expect(unkeptRes.message).toContain("bun run dev")

  // Mark the process kept (keep = 1) -> wrap_up succeeds and appends it to open.
  db.query("update processes set keep = 1 where session_id = ? and pid = ?").run("s_root", proc.pid)
  const okRes = await callWrapUp("s_root", baseArgs())
  expect(okRes.ok).toBe(true)
  expect(okRes.overview).toContain(`kept process bun run dev (PID ${proc.pid}, port 4321)`)

  const row = db.query("select data_json from journal where session_id = ? and event = 'session.wrapup'").get("s_root") as {
    data_json: string
  }
  const data = JSON.parse(row.data_json)
  expect(data.open).toEqual([{ what: `kept process bun run dev (PID ${proc.pid}, port 4321)`, owner: "Alex" }])
})

test("validates wrap_up inputs (summary length <= 300, shipped needs link or no_link_reason)", async () => {
  await decide(ev({ event: "prompt", session: "s_root", prompt: "go" }))

  const tooLong = await callWrapUp("s_root", { ...baseArgs(), summary: "x".repeat(301) })
  expect(tooLong.ok).toBe(false)
  expect(tooLong.message).toMatch(/300/)

  const missingLink = await callWrapUp("s_root", { ...baseArgs(), shipped: [{ what: "mystery change" }] })
  expect(missingLink.ok).toBe(false)
  expect(missingLink.message).toMatch(/link|no_link_reason/i)
})

test("success closes session workstreams, journals session.wrapup, and returns Markdown overview with links", async () => {
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_root", prompt: "ship feature", time: now }))
  upsertSession(db, { id: "s_other", tool: "opencode" })

  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws_1",
    "s_root",
    null,
    "Wrap up",
    "Ship wrap_up",
    now,
  )
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'blocked', ?)").run(
    "ws_2",
    "s_root",
    null,
    "Followup",
    "Second stream",
    now + 1,
  )
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws_other",
    "s_other",
    null,
    "Other",
    "Not mine",
    now,
  )

  const res = await callWrapUp("s_root", baseArgs())
  expect(res.ok).toBe(true)
  expect(res.overview!.split("\n")[0]).toBe("🏁 WRAPPED UP: Shipped wrap_up tool and stop-finish wrap-up nudge")
  expect(res.overview).toContain("https://github.com/org/repo/pull/42")
  expect(res.overview).toContain("local commit only, not pushed")
  expect(res.overview).toContain("bun test tests/wrap-up.test.ts -> all pass")
  expect(res.overview).not.toContain("### Open")
  expect(res.overview).not.toContain("### Later")

  const states = Object.fromEntries(
    (db.query("select id, state from workstreams").all() as { id: string; state: string }[]).map((r) => [r.id, r.state]),
  )
  expect(states).toEqual({ ws_1: "done", ws_2: "done", ws_other: "active" })

  const row = db
    .query("select turn, data_json from journal where session_id = ? and event = 'session.wrapup'")
    .get("s_root") as { turn: number; data_json: string }
  expect(row.turn).toBe(1)
  const data = JSON.parse(row.data_json)
  expect(data.turn).toBe(1)
  expect(data.summary).toBe("Shipped wrap_up tool and stop-finish wrap-up nudge")
  expect(data.shipped).toHaveLength(2)
  expect(data.proof).toBe("bun test tests/wrap-up.test.ts -> all pass")
  expect(data.open).toEqual([])
  expect(data.later).toEqual([])
  expect(data.workstreams_closed.sort()).toEqual(["ws_1", "ws_2"])
})

test("after wrap_up, wait_own/announced stops are allowed, focus/stale/objective nudges are suppressed in same turn, stop-proof stays on, and next prompt restores nudges", async () => {
  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_root", prompt: "turn 1", time: now }))
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws_1",
    "s_root",
    null,
    "Task",
    "Ship wrap_up",
    now,
  )

  for (let i = 1; i <= 39; i++) {
    await decide(ev({ event: "tool.after", session: "s_root", toolName: "read", input: { path: "/tmp/opencode/a.txt" }, time: now + i }))
  }

  const wrapped = await callWrapUp("s_root", baseArgs())
  expect(wrapped.ok).toBe(true)

  // Even if an active workstream or stale worker row appears during the wrapped turn, nudges stay silenced.
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws_after",
    "s_root",
    null,
    "Extra",
    "Should stay hidden until next prompt",
    now + 50,
  )
  expect(objectiveLine(db, "s_root")).toBeNull()

  const staleBorn = now - 35 * 60_000
  upsertSession(db, { id: "w_stale", tool: "opencode", parent_session_id: "s_root" })
  db.query("insert into workers(id, parent_session_id, worker_session_id, last_active_at, last_active_event) values(?, ?, ?, ?, ?)").run(
    ulid(staleBorn),
    "s_root",
    "w_stale",
    staleBorn,
    "tool.before",
  )

  // 40th tool.after in turn 1: both focus nudge and stale-worker injection are suppressed.
  const t40 = await decide(
    ev({ event: "tool.after", session: "s_root", toolName: "read", input: { path: "/tmp/opencode/a.txt" }, time: now + 60 }),
  )
  expect(t40.context).toBeUndefined()
  expect(db.query("select 1 from journal where session_id = ? and turn = 1 and event in ('focus.nudge', 'worker.stale')").all("s_root")).toHaveLength(0)

  // Stops with announced or wait_own replies are allowed once wrapped this turn.
  const sAnnounced = await decide(ev({ event: "stop", session: "s_root", reply: "Next I'll check the logs.", time: now + 70 }))
  expect(sAnnounced.outcome).toBe("allow")

  const sWaitOwn = await decide(ev({ event: "stop", session: "s_root", reply: "The worker is still running the checks.", time: now + 80 }))
  expect(sWaitOwn.outcome).toBe("allow")

  // Hard guard: stop-proof still denies an unverified code edit + done claim.
  await decide(ev({ event: "tool.after", session: "s_root", toolName: "edit", input: { path: "/tmp/opencode/app.ts" }, time: now + 85 }))
  const sProof = await decide(ev({ event: "stop", session: "s_root", reply: "Done, fixed app.ts.", time: now + 90 }))
  expect(sProof.outcome).toBe("deny")
  expect(sProof.ruleId).toBe("stop-proof")

  // New prompt from Alex bumps the turn -> root focus nudge fires again on the 40th tool of turn 2.
  await decide(ev({ event: "prompt", session: "s_root", prompt: "turn 2", time: now + 1000 }))
  expect(objectiveLine(db, "s_root")).toBe("Workstream objective: Should stay hidden until next prompt")

  let nudged = false
  for (let i = 1; i <= 40; i++) {
    const d = await decide(
      ev({ event: "tool.after", session: "s_root", toolName: "read", input: { path: "/tmp/opencode/a.txt" }, time: now + 1000 + i }),
    )
    if (i === 40) {
      expect(d.context).toContain("40 tools this turn")
      nudged = true
    }
  }
  expect(nudged).toBe(true)
})

test("done-stop with real work and no wrap_up sends back once per turn; second done-stop is allowed; chat-only done-stop is allowed", async () => {
  const now = Date.now()

  // 1. Shell push real work
  await decide(ev({ event: "prompt", session: "s_shell", prompt: "push the fix", time: now }))
  await decide(
    ev({
      event: "tool.after",
      session: "s_shell",
      toolName: "shell",
      input: { command: "git push origin feat-wrap-up" },
      time: now + 10,
    }),
  )
  const first = await decide(ev({ event: "stop", session: "s_shell", reply: "Pushed the fix to feat-wrap-up.", time: now + 20 }))
  expect(first.outcome).toBe("deny")
  expect(first.ruleId).toBe("stop-finish")
  expect(first.message).toBe(WRAPUP_NUDGE_MSG)

  const second = await decide(ev({ event: "stop", session: "s_shell", reply: "Pushed the fix to feat-wrap-up.", time: now + 30 }))
  expect(second.outcome).toBe("allow")

  // 2. Worker spawned this turn
  await decide(ev({ event: "prompt", session: "s_worker_parent", prompt: "delegate", time: now }))
  db.query("insert into workers(id, parent_session_id) values(?, ?)").run(ulid(now + 5), "s_worker_parent")
  const wFirst = await decide(ev({ event: "stop", session: "s_worker_parent", reply: "All set.", time: now + 20 }))
  expect(wFirst.outcome).toBe("deny")
  expect(wFirst.message).toBe(WRAPUP_NUDGE_MSG)
  expect((await decide(ev({ event: "stop", session: "s_worker_parent", reply: "All set.", time: now + 30 }))).outcome).toBe("allow")

  // 3. Bundle recorded this turn
  await decide(ev({ event: "prompt", session: "s_bundle", prompt: "verify", time: now }))
  append(db, { session_id: "s_bundle", event: "bundle", outcome: "green", data: { bundleId: ulid(now + 5), verdict: "green" }, time: now + 5 })
  const bFirst = await decide(ev({ event: "stop", session: "s_bundle", reply: "Verified green.", time: now + 20 }))
  expect(bFirst.outcome).toBe("deny")
  expect(bFirst.message).toBe(WRAPUP_NUDGE_MSG)

  // 4. approve_command tool.after this turn
  await decide(ev({ event: "prompt", session: "s_approve", prompt: "merge", time: now }))
  await decide(
    ev({
      event: "tool.after",
      session: "s_approve",
      toolName: "mcp:harness:approve_command",
      input: { command: "gh pr merge 10 -R a/b --squash" },
      time: now + 10,
    }),
  )
  const aFirst = await decide(ev({ event: "stop", session: "s_approve", reply: "PR #10 merged.", time: now + 20 }))
  expect(aFirst.outcome).toBe("deny")
  expect(aFirst.message).toBe(WRAPUP_NUDGE_MSG)

  // 5. Chat-only turn (no real work): done-stop allowed immediately
  await decide(ev({ event: "prompt", session: "s_chat", prompt: "what does wrap_up do?", time: now }))
  await decide(ev({ event: "tool.after", session: "s_chat", toolName: "read", input: { path: "/tmp/opencode/README.md" }, time: now + 5 }))
  const chatStop = await decide(ev({ event: "stop", session: "s_chat", reply: "It closes workstreams and silences nudges.", time: now + 10 }))
  expect(chatStop.outcome).toBe("allow")
})

test("refuses wrap_up when Jev outcome <= 0.2 without writing or closing workstreams, and allows when outcome is high", async () => {
  const fakeJevPath = join(dir, "fake-jev.ts")
  const outcomeFile = join(dir, "outcome.txt")
  writeFileSync(
    fakeJevPath,
    `#!${process.execPath}
const fs = require("node:fs")
const rl = require("node:readline").createInterface({ input: process.stdin })
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
rl.on("line", (l) => {
  const m = JSON.parse(l)
  if (m.method === "initialize") send(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-jev", version: "1" } })
  else if (m.method === "tools/list") send(m.id, { tools: [{ name: "ask_jev" }] })
  else if (m.method === "tools/call") send(m.id, { content: [{ type: "text", text: JSON.stringify({ answers: { outcome: { noul: Number(fs.readFileSync(${JSON.stringify(outcomeFile)}, "utf8")) } } }) }] })
})
`,
  )
  chmodSync(fakeJevPath, 0o755)
  process.env.HARNESS_JEV_MCP = fakeJevPath
  delete process.env.HARNESS_JUDGE

  const now = Date.now()
  await decide(ev({ event: "prompt", session: "s_root", prompt: "give Dan access to Meter", time: now }))
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws_meter",
    "s_root",
    null,
    "Meter access",
    "Give Dan access to Meter",
    now,
  )

  const meterArgs = {
    summary: "No change was needed",
    shipped: [{ what: "Checked Dan's Meter access", no_link_reason: "no change was needed" }],
    proof: "The prod Cognito pool has the user ... ECS services run 1/1 ... URL returns 302 ... api/main.py:216 gives the reader role to any Hub user.",
    open: [],
    later: [],
  }

  writeFileSync(outcomeFile, "0.05")
  const refused = await callWrapUp("s_root", meterArgs)
  expect(refused.ok).toBe(false)
  expect(refused.message).toContain("wrap up means the change is live in production")

  expect(db.query("select 1 from journal where session_id = ? and event = 'session.wrapup'").all("s_root")).toHaveLength(0)
  const refusedRow = db
    .query("select data_json from journal where session_id = ? and event = 'wrapup.refused'")
    .get("s_root") as { data_json: string } | null
  expect(refusedRow).not.toBeNull()
  expect(JSON.parse(refusedRow!.data_json)).toEqual({ p: 0.05, source: "jev" })
  const wsBefore = db.query("select state from workstreams where id = 'ws_meter'").get() as { state: string }
  expect(wsBefore.state).toBe("active")

  writeFileSync(outcomeFile, "0.95")
  const allowed = await callWrapUp("s_root", meterArgs)
  expect(allowed.ok).toBe(true)

  const row = db
    .query("select data_json from journal where session_id = ? and event = 'session.wrapup'")
    .get("s_root") as { data_json: string }
  expect(JSON.parse(row.data_json).outcome_p).toBe(0.95)
  const wsAfter = db.query("select state from workstreams where id = 'ws_meter'").get() as { state: string }
  expect(wsAfter.state).toBe("done")
})
