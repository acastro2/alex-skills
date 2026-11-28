import { expect, test } from "bun:test"
import { mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import type { CorpusCall } from "../src/eval/corpus.ts"
import { bucketDiff, latencyTable, percentile, runRoot, shorten, type Decided } from "../src/eval/replay.ts"

const call = (command: string, over: Partial<CorpusCall> = {}): CorpusCall => ({
  source: "claude",
  session: "s",
  cwd: "/work",
  time: 1,
  tool: "Bash",
  input: { command },
  hadResult: true,
  resultError: false,
  ...over,
})
const d = (i: number, outcome: string, ruleId: string | null = null): Decided => ({ i, outcome, ruleId })

const corpus = [call("a"), call("b"), call("c"), call("d"), call("e"), call("f")]

test("diff buckets: deny→allow, allow→deny, rule change, unchanged; counts per rule pair", () => {
  const oldD = [d(0, "deny", "destructive-git"), d(1, "allow"), d(2, "deny", "push-gate"), d(3, "allow", "advice"), d(4, "deny", "x"), d(5, "modify", "m")]
  const newD = [d(0, "allow"), d(1, "deny", "recursive-delete"), d(2, "deny", "main-checkout-write"), d(3, "allow", "advice"), d(4, "deny", "x"), d(5, "allow", "m")]
  const r = bucketDiff(corpus, oldD, newD)

  expect(r.total).toBe(6)
  expect(r.unchanged).toBe(3) // 3, 4 and modify→allow with the same rule
  expect(r.buckets["deny→allow"]!.byRule).toEqual({ "destructive-git -> -": 1 })
  expect(r.buckets["allow→deny"]!.byRule).toEqual({ "- -> recursive-delete": 1 })
  expect(r.buckets["rule-change"]!.byRule).toEqual({ "push-gate -> main-checkout-write": 1 })
})

test("diff keeps at most 20 examples per bucket, but counts all", () => {
  const n = 30
  const many = Array.from({ length: n }, (_, i) => call(`cmd ${i}`))
  const r = bucketDiff(
    many,
    many.map((_, i) => d(i, "deny", "r")),
    many.map((_, i) => d(i, "allow")),
  )
  expect(r.buckets["deny→allow"]!.count).toBe(30)
  expect(r.buckets["deny→allow"]!.examples).toHaveLength(20)
})

test("an example shows the command at most 160 chars, with secrets scrubbed", () => {
  const secret = "ghp_abcdefghijklmnopqrstuvwxyz0123456789"
  const text = shorten(call(`curl -H "Authorization: Bearer ${secret}" ${"x".repeat(400)}`))
  expect(text.length).toBeLessThanOrEqual(160)
  expect(text).not.toContain(secret)
  expect(text).toContain("[redacted]")
})

test("percentile is nearest-rank; latency table counts rows over 2500 ms per event and in total", () => {
  expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 50)).toBe(5)
  expect(percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95)).toBe(10)
  const rows = [
    { event: "tool.before", ms: 10 },
    { event: "tool.before", ms: 3000 },
    { event: "stop", ms: 20 },
  ]
  const t = Object.fromEntries(latencyTable(rows).map((r) => [r.event, r]))
  expect(t["tool.before"]).toMatchObject({ n: 2, max: 3000, over: 1 })
  expect(t["ALL"]).toMatchObject({ n: 3, over: 1 })
})

test("a root runs in its own subprocess with a fresh state dir: a recursive delete is denied, a read is allowed", async () => {
  const dir = mkdtempSync(join(tmpdir(), "replay-test-"))
  try {
    const file = join(dir, "corpus.jsonl")
    const calls = [call("rm -rf /home/someone/project", { cwd: dir }), call("ls", { cwd: dir })]
    writeFileSync(file, calls.map((c) => JSON.stringify(c)).join("\n") + "\n")
    const r = await runRoot(resolve(import.meta.dir, ".."), file)
    expect(r.decisions.map((x) => x.outcome)).toEqual(["deny", "allow"])
    expect(r.decisions[0]!.ruleId).toBe("recursive-delete")
    expect(r.stats).toMatchObject({ calls: 2, errors: 0 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
