import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-root-focus-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  closeCore()
  db = openLedger()
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  rmSync(dir, { recursive: true, force: true })
})

const ev = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "tool.after",
  tool: "opencode",
  session: "s_root",
  parentSession: null,
  cwd: "/tmp/opencode",
  time: Date.now(),
  ...over,
})

const expectedNudge = (count: number, objective: string) =>
  `harness: you have used ${count} tools this turn on: "${objective}". Is the next step still on it? If the objective is met, verify and report now; if you are stuck, say what blocks you.`

test("root session nudges on 40th and 80th tool.after with workstream objective and restarts on new turn", async () => {
  const objective = "Ship QMetry direct from Tool Gateway"
  await decide(ev({ event: "prompt", prompt: "turn 1" }))
  db.query(
    "insert into workstreams (id, owner_session_id, repo, title, objective, state, updated_at) values (?, ?, ?, ?, ?, 'active', ?)",
  ).run("ws_1", "s_root", "alex-skills", "QMetry", objective, Date.now())

  for (let i = 1; i <= 80; i++) {
    const d = await decide(ev({ toolName: "read", input: { filePath: "/tmp/opencode/a.txt" } }))
    if (i === 40 || i === 80) {
      expect(d.context).toBe(expectedNudge(i, objective))
    } else {
      expect(d.context).toBeUndefined()
    }
  }

  await decide(ev({ event: "prompt", prompt: "turn 2" }))

  for (let i = 1; i <= 40; i++) {
    const d = await decide(ev({ toolName: "read", input: { filePath: "/tmp/opencode/a.txt" } }))
    if (i === 40) {
      expect(d.context).toBe(expectedNudge(40, objective))
    } else {
      expect(d.context).toBeUndefined()
    }
  }

  const rows = db
    .query("select turn, data_json from journal where session_id = ? and event = 'focus.nudge' order by seq")
    .all("s_root") as { turn: number; data_json: string }[]
  expect(rows.map((r) => ({ turn: r.turn, data: JSON.parse(r.data_json) }))).toEqual([
    { turn: 1, data: { count: 40, root: true, turn: 1 } },
    { turn: 1, data: { count: 80, root: true, turn: 1 } },
    { turn: 2, data: { count: 40, root: true, turn: 2 } },
  ])
})
