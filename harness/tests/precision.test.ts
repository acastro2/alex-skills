import { expect, test } from "bun:test"
import { allocate, spotcheck, stats, stratify, toLabel, turnContext, wilson, type Item, type Label } from "../src/eval/precision.ts"

const rows = (counts: Record<string, number>) =>
  Object.entries(counts).flatMap(([rule_id, n]) => Array.from({ length: n }, (_, i) => ({ rule_id, n: i })))
const tally = (xs: { rule_id: string }[]) => xs.reduce((m, x) => ({ ...m, [x.rule_id]: (m[x.rule_id] ?? 0) + 1 }), {} as Record<string, number>)

test("stratify: every rule gets min(count, 10), the total is met, and the rest is proportional", () => {
  const counts = { big: 300, mid: 100, ten: 10, small: 3, one: 1 }
  const got = tally(stratify(rows(counts), 200, 7))
  expect(Object.values(got).reduce((a, b) => a + b, 0)).toBe(200)
  expect(got.ten).toBe(10)
  expect(got.small).toBe(3)
  expect(got.one).toBe(1)
  // 200 - (10+10+10+3+1) = 166 left, split 300:100 over big and mid (ten, small, one are used up)
  expect(got.big).toBe(10 + 125)
  expect(got.mid).toBe(10 + 41)
})

test("stratify: a population under the total comes back whole; a rule never gives more than it has", () => {
  expect(allocate({ a: 5, b: 2 }, 200)).toEqual({ a: 5, b: 2 })
  const got = allocate({ a: 1000, b: 12 }, 100)
  expect(got.a + got.b).toBe(100)
  expect(got.b).toBeLessThanOrEqual(12)
  expect(got.b).toBeGreaterThanOrEqual(10)
})

test("stratify: the same seed gives the same rows, another seed does not", () => {
  const r = rows({ a: 50, b: 50 })
  const a1 = stratify(r, 20, 1).map((x) => `${x.rule_id}${x.n}`)
  expect(stratify(r, 20, 1).map((x) => `${x.rule_id}${x.n}`)).toEqual(a1)
  expect(stratify(r, 20, 2).map((x) => `${x.rule_id}${x.n}`)).not.toEqual(a1)
})

test("stratify: more rules than the floor allows still fits the total", () => {
  const counts = Object.fromEntries(Array.from({ length: 30 }, (_, i) => [`r${i}`, 40]))
  const got = stratify(rows(counts), 100, 1)
  expect(got.length).toBe(100)
  expect(Object.keys(tally(got)).length).toBe(30)
})

test("wilson: matches published 95% intervals", () => {
  const near = (a: number, b: number) => expect(Math.abs(a - b)).toBeLessThan(0.0006)
  const z = wilson(0, 20)
  near(z.lo, 0)
  near(z.hi, 0.1611)
  const o = wilson(1, 10)
  near(o.lo, 0.0179)
  near(o.hi, 0.4041)
  const h = wilson(5, 10)
  near(h.lo, 0.2366)
  near(h.hi, 0.7634)
  expect(wilson(0, 0)).toEqual({ lo: 0, hi: 1 })
})

test("spotcheck: 20% by seed plus every unsure item, no repeats", () => {
  const items = Array.from({ length: 50 }, (_, i) => ({ id: String(i), unsure: i === 3 || i === 40 }))
  const got = spotcheck(items, 0.2, 5)
  const ids = got.map((g) => g.id)
  expect(new Set(ids).size).toBe(ids.length)
  expect(ids).toContain("3")
  expect(ids).toContain("40")
  expect(got.length).toBeGreaterThanOrEqual(10)
  expect(got.length).toBeLessThanOrEqual(12)
  expect(spotcheck(items, 0.2, 5).map((g) => g.id)).toEqual(ids)
})

test("toLabel: below 0.80 or a disagreeing swapped answer is UNSURE", () => {
  const sure = toLabel("1", { a: { choice: "FALSE", confidence: 0.95 }, b: { choice: "FALSE", confidence: 0.9 } })!
  expect(sure).toMatchObject({ value: "FALSE", unsure: false, confidence: 0.9 })
  expect(toLabel("2", { a: { choice: "TRUE", confidence: 0.79 }, b: { choice: "TRUE", confidence: 0.9 } })!.unsure).toBe(true)
  expect(toLabel("3", { a: { choice: "TRUE", confidence: 0.99 }, b: { choice: "FALSE", confidence: 0.99 } })!.unsure).toBe(true)
  expect(toLabel("4", {})).toBeNull()
})

test("stats: false rate, Wilson bound and flags per rule", () => {
  const mk = (rule_id: string, id: string) => ({ id, rule_id }) as Item
  const items = [...Array.from({ length: 20 }, (_, i) => mk("good", `g${i}`)), ...Array.from({ length: 10 }, (_, i) => mk("bad", `b${i}`))]
  const labels: Label[] = [
    ...Array.from({ length: 20 }, (_, i) => ({ id: `g${i}`, value: "TRUE" as const, confidence: 0.9, unsure: false, agree: true })),
    ...Array.from({ length: 10 }, (_, i) => ({ id: `b${i}`, value: i < 3 ? ("FALSE" as const) : ("TRUE" as const), confidence: i === 9 ? 0.5 : 0.9, unsure: i === 9, agree: true })),
  ]
  const [bad, good] = stats(items, labels)
  expect(good).toMatchObject({ rule: "good", n: 20, false: 0, unsure: 0 })
  expect(good!.hi).toBeCloseTo(0.1611, 3)
  expect(good!.flag).toBe(true) // 0 of 20 cannot prove 5%: the upper bound is over 15%
  expect(bad).toMatchObject({ rule: "bad", n: 10, false: 3, unsure: 1, flag: true })
})

test("turnContext: prompt, this turn's calls, and the first action after the decision", () => {
  const evs = [
    { t: 1, kind: "prompt" as const, text: "old" },
    { t: 5, kind: "prompt" as const, text: "fix it" },
    { t: 6, kind: "call" as const, text: "shell: ls" },
    { t: 9, kind: "call" as const, text: "shell: rm -rf x" },
    { t: 12, kind: "call" as const, text: "shell: rm a b" },
  ]
  const c = turnContext(evs, 10, "shell: rm -rf x")
  expect(c.prompt).toBe("fix it")
  expect(c.calls).toEqual(["shell: ls", "shell: rm -rf x"])
  expect(c.next).toBe("tool call shell: rm a b")
})
