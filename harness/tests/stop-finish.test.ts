import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import type { HarnessEvent } from "../src/types.ts"

// stop-finish (Alex 2026-11-30): up to 3 nudges before a root session hands the turn back.
let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-finish-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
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
  v: 1, event: "stop", tool: "claude", session: "s1", parentSession: null, cwd: "/tmp", time: Date.now(), ...over,
})
const stop = (reply: string, over: Partial<HarnessEvent> = {}) => decide(ev({ reply, stopActive: true, ...over }))

test("a hand-back is nudged 3 times in a turn, then the stop goes through", async () => {
  await decide(ev({ event: "prompt", prompt: "go" }))
  for (let i = 0; i < 3; i++) {
    const d = await stop("Pushed the change.")
    expect(d.outcome).toBe("deny")
    expect(d.ruleId).toBe("stop-finish")
  }
  expect((await stop("Pushed the change.")).outcome).toBe("allow")
})

test("no nudge when the reply asks Alex, names a blocker only he can clear, or is a worker", async () => {
  await decide(ev({ event: "prompt", prompt: "go" }))
  expect((await stop("Should I merge it now?")).outcome).toBe("allow")
  expect((await stop("Waiting for your HARNESS-OK abcd1234 ef567890.")).outcome).toBe("allow")
  expect((await stop("Pushed the change.", { session: "w1", parentSession: "s1" })).outcome).toBe("allow")
})
