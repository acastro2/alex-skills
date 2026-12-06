import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fromClaude } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-turn-budget-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  delete process.env.HARNESS_TURN_BUDGET
  closeCore()
  db = openLedger()
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  delete process.env.HARNESS_TURN_BUDGET
  rmSync(dir, { recursive: true, force: true })
})

const ev = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "tool.before",
  tool: "opencode",
  session: "s_root",
  parentSession: null,
  cwd: "/tmp/opencode",
  time: Date.now(),
  toolName: "shell",
  input: { command: "echo ok" },
  ...over,
})

test("root turn warns once at 120/150, denies work tools at 150, allows exempt tools at cap, and resets on new prompt", async () => {
  await decide(ev({ event: "prompt", prompt: "turn 1" }))

  for (let i = 1; i <= 119; i++) {
    const d = await decide(ev({ toolName: "shell", input: { command: `echo ${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  // 120th call: 80% warning injected once
  const warn = await decide(ev({ toolName: "shell", input: { command: "echo 120" } }))
  expect(warn.outcome).toBe("allow")
  expect(warn.ruleId).toBe("turn-budget")
  expect(warn.context).toBe(
    "Turn budget: 120/150 tool calls this turn. Finish the current step, summarize, and hand long work to a worker or babysitter.",
  )

  for (let i = 121; i <= 149; i++) {
    const d = await decide(ev({ toolName: "shell", input: { command: `echo ${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  // 150th call: work tool denied
  const cap = await decide(ev({ toolName: "shell", input: { command: "echo 150" } }))
  expect(cap.outcome).toBe("deny")
  expect(cap.ruleId).toBe("turn-budget")
  expect(cap.message).toBe(
    "Turn budget reached (150 tool calls). Stop and report to Alex: what is done, what is left, the next step. He can say continue for a fresh budget.",
  )

  // Other work tools also denied at cap
  const editDenied = await decide(ev({ toolName: "edit", input: { path: "/tmp/opencode/a.txt" } }))
  expect(editDenied.outcome).toBe("deny")
  expect(editDenied.ruleId).toBe("turn-budget")

  const wtDenied = await decide(ev({ toolName: "mcp:harness:worktree_new", input: { session: "s_root", name: "x" } }))
  expect(wtDenied.outcome).toBe("deny")
  expect(wtDenied.ruleId).toBe("turn-budget")

  // Exempt tools stay allowed at cap
  for (const call of [
    ev({ toolName: "question", input: { questions: [] } }),
    ev({ toolName: "askuserquestion", input: { questions: [] } }),
    ev({ toolName: "read", input: { path: "/tmp/opencode/a.txt" } }),
    ev({ toolName: "grep", input: { pattern: "foo" } }),
    ev({ toolName: "glob", input: { pattern: "*.ts" } }),
    ev({ toolName: "subagent", input: { model: "cursor/gemini-4-hydrogen#High", agent: "explore", prompt: "check" } }),
    ev({ toolName: "mcp:harness:wrap_up", input: { session: "s_root" } }),
    ev({ toolName: "mcp:harness:workstream_update", input: { session: "s_root" } }),
    ev({ toolName: "mcp:harness:verify", input: { session: "s_root" } }),
    ev({ toolName: "mcp:harness:harness_query", input: { session: "s_root" } }),
    ev({ toolName: "mcp:harness:agents", input: { session: "s_root" } }),
  ]) {
    const d = await decide(call)
    expect(d.outcome).toBe("allow")
  }

  // Journal recorded turn.budget warn (once) and deny rows with counts
  const rows = db
    .query("select turn, rule_id, outcome, data_json from journal where session_id = ? and event = 'turn.budget' order by seq")
    .all("s_root") as { turn: number; rule_id: string; outcome: string; data_json: string }[]
  const warns = rows.filter((r) => JSON.parse(r.data_json).kind === "warn")
  const denies = rows.filter((r) => JSON.parse(r.data_json).kind === "deny")
  expect(warns).toHaveLength(1)
  expect(warns[0]).toMatchObject({ turn: 1, rule_id: "turn-budget", outcome: "warn" })
  expect(JSON.parse(warns[0]!.data_json)).toMatchObject({ kind: "warn", count: 120, budget: 150 })
  expect(denies.length).toBeGreaterThanOrEqual(3)
  expect(denies[0]).toMatchObject({ turn: 1, rule_id: "turn-budget", outcome: "deny" })
  expect(JSON.parse(denies[0]!.data_json)).toMatchObject({ kind: "deny", count: 150, budget: 150 })

  // New prompt resets the budget
  await decide(ev({ event: "prompt", prompt: "continue" }))
  const fresh = await decide(ev({ toolName: "shell", input: { command: "echo fresh" } }))
  expect(fresh.outcome).toBe("allow")
  expect(fresh.context).toBeUndefined()
})

test("HARNESS_TURN_BUDGET overrides the default budget", async () => {
  process.env.HARNESS_TURN_BUDGET = "10"
  await decide(ev({ event: "prompt", prompt: "small budget" }))

  for (let i = 1; i <= 7; i++) {
    const d = await decide(ev({ toolName: "shell", input: { command: `echo ${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  const w = await decide(ev({ toolName: "shell", input: { command: "echo 8" } }))
  expect(w.outcome).toBe("allow")
  expect(w.context).toBe(
    "Turn budget: 8/10 tool calls this turn. Finish the current step, summarize, and hand long work to a worker or babysitter.",
  )

  const ninth = await decide(ev({ toolName: "shell", input: { command: "echo 9" } }))
  expect(ninth.outcome).toBe("allow")
  expect(ninth.context).toBeUndefined()

  const tenth = await decide(ev({ toolName: "shell", input: { command: "echo 10" } }))
  expect(tenth.outcome).toBe("deny")
  expect(tenth.ruleId).toBe("turn-budget")
  expect(tenth.message).toBe(
    "Turn budget reached (10 tool calls). Stop and report to Alex: what is done, what is left, the next step. He can say continue for a fresh budget.",
  )
})

test("worker sessions (OpenCode child and Claude subagent) are never counted or blocked", async () => {
  process.env.HARNESS_TURN_BUDGET = "5"

  // OpenCode child session
  await decide(ev({ event: "prompt", session: "s_worker", parentSession: "s_root", prompt: "work" }))
  for (let i = 1; i <= 10; i++) {
    const d = await decide(ev({ session: "s_worker", parentSession: "s_root", toolName: "shell", input: { command: `echo ${i}` } }))
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }
  const workerRows = db.query("select 1 from journal where session_id = 's_worker' and event = 'turn.budget'").all()
  expect(workerRows).toHaveLength(0)

  // Claude subagent shares parent session_id with agent_id; must neither block nor consume root turn budget
  await decide(fromClaude("prompt", { session_id: "c_root", cwd: "/tmp/opencode", prompt: "turn 1" }))
  for (let i = 1; i <= 10; i++) {
    const d = await decide(
      fromClaude("tool.before", {
        session_id: "c_root",
        agent_id: "agent-1",
        cwd: "/tmp/opencode",
        tool_name: "Bash",
        tool_input: { command: `echo sub ${i}` },
      }),
    )
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }

  // Root calls start fresh at 1..3 (no inject yet; budget is 5, warn is 4)
  for (let i = 1; i <= 3; i++) {
    const d = await decide(
      fromClaude("tool.before", {
        session_id: "c_root",
        cwd: "/tmp/opencode",
        tool_name: "Bash",
        tool_input: { command: `echo root ${i}` },
      }),
    )
    expect(d.outcome).toBe("allow")
    expect(d.context).toBeUndefined()
  }
  const rootWarn = await decide(
    fromClaude("tool.before", {
      session_id: "c_root",
      cwd: "/tmp/opencode",
      tool_name: "Bash",
      tool_input: { command: "echo root 4" },
    }),
  )
  expect(rootWarn.outcome).toBe("allow")
  expect(rootWarn.context).toBe(
    "Turn budget: 4/5 tool calls this turn. Finish the current step, summarize, and hand long work to a worker or babysitter.",
  )
})
