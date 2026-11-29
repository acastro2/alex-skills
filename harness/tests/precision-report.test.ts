import { expect, test } from "bun:test"
import { mkdtempSync, readFileSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { main } from "../src/eval/precision.ts"

// The daily SLO report (src/eval/daily.ts) reads precision/report.json for T2 and T2b. `report` must write it.
test("report writes report.json with one row per rule, in the shape daily.ts reads", async () => {
  const state = mkdtempSync(join(tmpdir(), "prec-"))
  const dir = join(state, "precision")
  mkdirSync(dir, { recursive: true })
  const item = (id: string, rule_id: string) => ({
    id, seq: Number(id), kind: "deny", rule_id, session_id: "s", time: 0, reason: "r", turn_calls: [], transcript: "none",
  })
  writeFileSync(join(dir, "items.jsonl"), [item("1", "stop-proof"), item("2", "stop-proof"), item("3", "push-gate")].map((x) => JSON.stringify(x)).join("\n") + "\n")
  const lab = (id: string, value: string) => ({ id, value, confidence: 0.9, unsure: false, agree: true })
  writeFileSync(join(dir, "labels.jsonl"), [lab("1", "FALSE"), lab("2", "TRUE"), lab("3", "TRUE")].map((x) => JSON.stringify(x)).join("\n") + "\n")
  const old = process.env.HARNESS_STATE_DIR
  process.env.HARNESS_STATE_DIR = state
  const log = console.log
  console.log = () => {}
  try {
    await main(["report"])
  } finally {
    console.log = log
    if (old === undefined) delete process.env.HARNESS_STATE_DIR
    else process.env.HARNESS_STATE_DIR = old
  }
  const rows = JSON.parse(readFileSync(join(dir, "report.json"), "utf8"))
  expect(Array.isArray(rows)).toBe(true)
  const stop = rows.find((r: any) => r.rule === "stop-proof")
  expect(stop).toMatchObject({ rule: "stop-proof", n: 2, false: 1, rate: 0.5 })
  expect(typeof stop.lo).toBe("number")
  expect(typeof stop.hi).toBe("number")
  expect(rows.find((r: any) => r.rule === "push-gate")).toMatchObject({ n: 1, false: 0 })
})
