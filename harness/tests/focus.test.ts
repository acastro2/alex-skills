// Worker focus nudge: every 15th tool.after of a worker quotes its OBJECTIVE:; root sessions never get it.
import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { verifyChain } from "../src/ledger/journal.ts"
import { FOCUS_EVERY } from "../src/policies/focus.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-focus-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  closeCore()
})

afterEach(() => {
  closeCore()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

const ev = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "tool.after",
  tool: "opencode",
  session: "ses_worker",
  parentSession: "ses_parent",
  cwd: "/tmp",
  time: Date.now(),
  toolName: "read",
  input: { path: "/tmp/a.txt" },
  output: "ok",
  failed: false,
  ...over,
})

test("OpenCode worker gets the focus nudge with its objective on calls 15 and 30 only", async () => {
  const expected =
    'harness: stay on your objective: "fix the parser". Do only that, the smallest change that holds; no extras, no exploring past the files you need. Finish, run your ACCEPTANCE commands, report.'

  await decide(
    ev({
      event: "prompt",
      toolName: undefined,
      input: undefined,
      output: undefined,
      prompt: "HARNESS-CONTRACT v1\n- Load the `coding` skill first.\n\nOBJECTIVE: fix the parser\nACCEPTANCE:\nbun test",
    }),
  )

  const hits: number[] = []
  for (let i = 1; i <= FOCUS_EVERY * 2 + 5; i++) {
    const d = await decide(ev({ time: Date.now() + i }))
    if (d.context?.includes("harness: stay on your")) {
      expect(d.context).toBe(expected)
      hits.push(i)
    }
  }
  expect(hits).toEqual([15, 30])

  const db = openLedger()
  try {
    const rows = db
      .query("select data_json from journal where session_id = ? and event = 'focus.nudge' order by seq")
      .all("ses_worker") as { data_json: string }[]
    expect(rows.map((r) => JSON.parse(r.data_json))).toEqual([
      { count: 15, worker_session: "ses_worker" },
      { count: 30, worker_session: "ses_worker" },
    ])
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    db.close()
  }
})

test("root session never gets the focus nudge at any count", async () => {
  await decide(
    ev({
      event: "prompt",
      session: "ses_root",
      parentSession: null,
      toolName: undefined,
      input: undefined,
      output: undefined,
      prompt: "OBJECTIVE: root work",
    }),
  )

  for (let i = 1; i <= FOCUS_EVERY * 2 + 5; i++) {
    const d = await decide(ev({ session: "ses_root", parentSession: null, time: Date.now() + i }))
    expect(d.context ?? "").not.toContain("harness: stay on your")
  }

  const db = openLedger()
  try {
    const n = (db.query("select count(*) as n from journal where event = 'focus.nudge'").get() as { n: number }).n
    expect(n).toBe(0)
  } finally {
    db.close()
  }
})
