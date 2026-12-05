import { expect, test } from "bun:test"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import { join } from "node:path"
import { isNudgePrompt, runGateReport } from "../src/jobs/gate-report.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"

const DAY = 24 * 3_600_000

test("isNudgePrompt classifies short nudges and rejects substantive prompts", () => {
  for (const s of ["continue", "Continue.", "ok", "OK!", "go", "go!", "is it done", "is it done?", "?", "???"]) {
    expect(isNudgePrompt(s)).toBe(true)
  }
  for (const s of ["", "   ", "ok, fix the bug in foo.ts", "continue implementing gate-report", "what is the status of PR 42?"]) {
    expect(isNudgePrompt(s)).toBe(false)
  }
})

test("runGateReport counts gate decisions, refusal factor means, and continue rate from fixed journal rows", async () => {
  mkdirSync("/tmp/opencode", { recursive: true })
  const dir = mkdtempSync(join("/tmp/opencode", "harness-gate-report-test-"))
  const db = openLedger(join(dir, "ledger.db"))
  try {
    const now = Date.UTC(2026, 11, 12, 0, 0, 0) // 2026-12-12T00:00:00Z
    upsertSession(db, { id: "root-1", tool: "opencode" })
    upsertSession(db, { id: "sub-1", tool: "opencode", parent_session_id: "root-1" })

    // Gate rows in last 7 days
    append(db, {
      session_id: "root-1",
      time: now - 2 * DAY,
      event: "ci.gate",
      outcome: "deny",
      data: { decision: "refuse", repo: "acastro2/alex-skills", pr: 10, p: 0.9, factors: { covers: 0.9, flaky: 0.1, prod: 0.8 } },
    })
    append(db, {
      session_id: "root-1",
      time: now - 1 * DAY,
      event: "ci.gate",
      outcome: "deny",
      data: { decision: "refuse", repo: "acastro2/alex-skills", pr: 11, p: 0.85, factors: { covers: 0.7, flaky: 0.3 } },
    })
    append(db, {
      session_id: "root-1",
      time: now - 1 * DAY,
      event: "ci.gate",
      outcome: "allow",
      data: { decision: "unsure", repo: "acastro2/alex-skills", pr: 12, p: 0.5 },
    })
    append(db, {
      session_id: "root-1",
      time: now - 1 * DAY,
      event: "ci.gate",
      outcome: "allow",
      data: { decision: "unrelated", repo: "acastro2/alex-skills", pr: 13, p: 0.1 },
    })
    append(db, {
      session_id: "root-1",
      time: now - 3 * DAY,
      event: "deploy.gate",
      outcome: "deny",
      data: { decision: "refuse", repo: "org/app", run_id: 99, p: 0.92, factors: { destroy: 0.95, scope: 0.85, data: 0.6 } },
    })
    append(db, {
      session_id: "root-1",
      time: now - 2 * DAY,
      event: "deploy.gate",
      outcome: "allow",
      data: { decision: "match", repo: "org/app", run_id: 100, p: 0.08 },
    })
    append(db, {
      session_id: "root-1",
      time: now - 2 * DAY,
      event: "review.gate",
      outcome: "allow",
      data: { decision: "clean", repo: "org/app", pr: 55, p: 0.05 },
    })
    // Out-of-window gate row (8 days ago): must not be counted
    append(db, {
      session_id: "root-1",
      time: now - 8 * DAY,
      event: "ci.gate",
      outcome: "deny",
      data: { decision: "refuse", repo: "acastro2/alex-skills", pr: 1, p: 0.99, factors: { covers: 1 } },
    })

    // Root prompts in last 7 days: 2 nudges / 4 total = 50%
    for (const text of ["continue", "is it done?", "fix the login bug", "add a timeout to fetch"]) {
      append(db, { session_id: "root-1", time: now - DAY, event: "prompt", prompt_text: text })
    }
    // Subagent prompt in last 7 days: must be excluded
    append(db, { session_id: "sub-1", time: now - DAY, event: "prompt", prompt_text: "continue" })

    // Root prompts in previous 7 days (8..14d ago): 1 nudge / 4 total = 25%
    for (const text of ["ok.", "review PR 5", "check the deploy logs", "run the migration"]) {
      append(db, { session_id: "root-1", time: now - 10 * DAY, event: "prompt", prompt_text: text })
    }

    const outDir = join(dir, "reports")
    const summary = await runGateReport(db, { now, outDir, noGh: true })
    expect(summary).toContain("7 gate events")
    expect(summary).toContain("3 refusals")
    expect(summary).toContain("continue 50.0%")

    const reportFile = join(outDir, "gate-2026-12-12.md")
    expect(existsSync(reportFile)).toBe(true)
    const md = readFileSync(reportFile, "utf8")
    expect(md).toContain("| `ci.gate` | 4 | 2 | 1 | 1 |")
    expect(md).toContain("| `deploy.gate` | 2 | 1 | 0 | 1 |")
    expect(md).toContain("| `review.gate` | 1 | 0 | 0 | 1 |")
    expect(md).toContain("covers=0.80 (n=2)")
    expect(md).toContain("flaky=0.20 (n=2)")
    expect(md).toContain("prod=0.80 (n=1)")
    expect(md).toContain("| Last 7 days | 2 | 4 | 50.0% | +25.0 pp |")
    expect(md).toContain("| Previous 7 days | 1 | 4 | 25.0% | — |")

    const row = db
      .query("select event, outcome, reason, data_json from journal where event = 'report.gate' order by seq desc limit 1")
      .get() as { event: string; outcome: string; reason: string; data_json: string } | null
    expect(row).not.toBeNull()
    expect(row!.outcome).toBe("ok")
    expect(row!.reason).toBe(reportFile)
    const data = JSON.parse(row!.data_json)
    expect(data.gates["ci.gate"].refuse).toBe(2)
    expect(data.gates["ci.gate"].refusalFactors.covers).toEqual({ mean: 0.8, n: 2 })
    expect(data.gates["deploy.gate"].refusalFactors.destroy).toEqual({ mean: 0.95, n: 1 })
    expect(data.nudge.current).toEqual({ nudges: 2, total: 4, rate: 0.5 })
    expect(data.nudge.previous).toEqual({ nudges: 1, total: 4, rate: 0.25 })
    expect(data.nudge.delta_pp).toBe(25)
  } finally {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  }
})
