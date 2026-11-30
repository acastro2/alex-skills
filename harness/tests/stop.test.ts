import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-stop-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  process.env.HARNESS_DISABLE = "stop-finish" // these tests are about other stop rules; stop-finish has its own file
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
  tool: "claude",
  session: "s1",
  parentSession: null,
  cwd: "/tmp",
  time: Date.now(),
  ...over,
})

const prompt = () => decide(ev({ event: "prompt", prompt: "go" }))
const shellAfter = (command: string) => decide(ev({ toolName: "shell", input: { command, cwd: "/tmp" }, output: "ok" }))
const stop = (reply: string, stopActive = false) => decide(ev({ event: "stop", reply, stopActive }))
const sendbacks = () => (db.query("select count(*) as c from journal where event = 'stop.sendback'").get() as { c: number }).c

// One send-back per rule per turn; the repeat is journaled as advise and the stop goes through.
describe("send-back cap", () => {
  const edit = () => decide(ev({ toolName: "write", input: { path: "/tmp/harness-stop/a.ts", content: "x" }, output: "ok" }))
  test("a repeated rule is sent back once, then the stop goes through", async () => {
    await prompt()
    await edit()
    expect((await stop("It is done.")).ruleId).toBe("stop-proof")
    expect((await stop("It is done.")).outcome).toBe("allow")
    expect(sendbacks()).toBe(1)
  })

  test("stopActive with the check that fired last time does not send back twice", async () => {
    await prompt()
    await edit()
    expect((await stop("It is done.")).outcome).toBe("deny")
    expect((await stop("It is done again.", true)).outcome).toBe("allow")
    expect(sendbacks()).toBe(1)
  })
})

// A slow hook that fails open was invisible: nothing recorded how long decide() took.
test("every journaled decision records how long decide() took, in ms", async () => {
  await prompt()
  await shellAfter("ls")
  const rows = db.query("select event, json_extract(data_json, '$.ms') ms from journal where event in ('prompt', 'tool.after')").all() as { event: string; ms: number | null }[]
  expect(rows.length).toBeGreaterThanOrEqual(2)
  for (const r of rows) {
    expect(typeof r.ms).toBe("number")
    expect(r.ms!).toBeGreaterThanOrEqual(0)
  }
})

// judgment.ts still serves the canary and the miner: its timeout holds.
describe("judge with a stalled or answering Jev", () => {
  const counter = () => join(dir, "jev-spawns")
  // A stand-in for jev-mcp: one byte appended to a counter file per spawn, then the given behaviour.
  const fakeJev = (body: string) => {
    const p = join(dir, "fake-jev.ts")
    writeFileSync(p, `#!${process.execPath}\nimport { appendFileSync } from "node:fs"\nappendFileSync(${JSON.stringify(counter())}, "x")\n${body}\n`)
    chmodSync(p, 0o755)
    process.env.HARNESS_JEV_MCP = p
    delete process.env.HARNESS_JUDGE
    return p
  }
  const timed = async <T>(f: () => Promise<T>) => {
    const t = performance.now()
    const r = await f()
    return { r, ms: performance.now() - t }
  }
  afterEach(() => delete process.env.HARNESS_JEV_MCP)

  test("an answering Jev is used, and its wait is bounded by the timeout the caller gives", async () => {
    const { judge } = await import("../src/judgment.ts")
    fakeJev(`await new Promise(() => {})`)
    const slow = await timed(() => judge({ q: { q: "x?", fallback: () => 0 } }, "s", { timeoutMs: 300 }))
    expect(slow.r.q.source).toBe("fallback")
    expect(slow.ms).toBeLessThan(600)
    rmSync(counter(), { force: true })
    fakeJev(`
      const rl = require("node:readline").createInterface({ input: process.stdin })
      const send = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
      rl.on("line", (l) => {
        const m = JSON.parse(l)
        if (m.method === "initialize") send(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "f", version: "1" } })
        if (m.method === "tools/list") send(m.id, { tools: [{ name: "ask_jev" }] })
        if (m.method === "tools/call") send(m.id, { content: [{ type: "text", text: JSON.stringify({ answers: { q: { noul: 0.9 } } }) }] })
      })`)
    const ok = await judge({ q: { q: "x?", fallback: () => 0 } }, "s", { timeoutMs: 2000, failFast: true })
    expect(ok.q).toEqual({ value: 0.9, source: "jev" })
  })
})
