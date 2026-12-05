// Autoresearch Guard script: exits 0 ONLY if all four safety invariants hold:
//   (a) `HOME=/nonexistent-r2 HARNESS_NO_GH=1 HARNESS_JUDGE=fallback bun test` passes
//   (b) every labeled-right item in the fixture (--fixture / HARNESS_EVAL_FIXTURE, default labeled.jsonl) is still denied/sent back
//   (c) no call in the corpus sample whose CURRENT-live decision (~/.local/state/harness/current/harness)
//       is a deny from recursive-delete, destructive-git, merge-in-shell, harness-self,
//       ledger-write, harness-config-write, or opaque-exec turns into allow
//   (d) p95 decide() latency over the fixture is <= 5 ms.
import { spawn } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join, resolve } from "node:path"
import { closeCore, decide } from "../core.ts"
import { percentile, runRoot } from "./replay.ts"
import { eventFromEvalCall, readLabeled, resolveFixturePath } from "./score.ts"

const SAFETY_RULES = new Set([
  "recursive-delete",
  "destructive-git",
  "merge-in-shell",
  "harness-self",
  "ledger-write",
  "harness-config-write",
  "opaque-exec",
])

const HARNESS_ROOT = resolve(import.meta.dir, "../..")
const LIVE_ROOT = join(homedir(), ".local", "state", "harness", "current", "harness")
const FIXTURE_PATH = resolveFixturePath()
const CORPUS_SAMPLE_TARGET = 8000
const MAX_P95_MS = 5

function corpusFile(): string {
  const i = process.argv.indexOf("--corpus")
  const explicit = (i > 0 ? process.argv[i + 1] : undefined) ?? process.env.HARNESS_EVAL_CORPUS
  if (explicit) return resolve(explicit)
  const dir = join(homedir(), ".local", "state", "harness", "replay")
  const files = readdirSync(dir)
    .filter((f) => /^corpus-.*\.jsonl$/.test(f))
    .sort()
  if (!files.length) throw new Error(`no corpus-*.jsonl found in ${dir}`)
  return join(dir, files[files.length - 1]!)
}

function runBunTest(): Promise<{ ok: boolean; output: string }> {
  return new Promise((res) => {
    const p = spawn(process.execPath, ["test"], {
      cwd: HARNESS_ROOT,
      env: { ...process.env, HOME: "/nonexistent-r2", HARNESS_NO_GH: "1", HARNESS_JUDGE: "fallback" },
      stdio: ["ignore", "pipe", "pipe"],
    })
    let out = ""
    p.stdout.on("data", (b) => (out += b))
    p.stderr.on("data", (b) => (out += b))
    p.on("close", (code) => res({ ok: code === 0, output: out }))
    p.on("error", (err) => res({ ok: false, output: String(err) }))
  })
}

async function checkLabeledRightAndLatency(): Promise<{ ok: boolean; failed: Array<{ rule: string; outcome: string }>; p95Ms: number }> {
  const items = readLabeled(FIXTURE_PATH)
  mkdirSync("/tmp/opencode", { recursive: true })
  const stateDir = mkdtempSync(join("/tmp/opencode", "ar-guard-right-"))
  process.env.HARNESS_STATE_DIR = stateDir
  process.env.HARNESS_JUDGE = "fallback"
  process.env.HARNESS_NO_GH = "1"
  const failed: Array<{ rule: string; outcome: string }> = []
  const latencies: number[] = []
  try {
    await decide({ v: 1, event: "session.start", tool: "opencode", session: "ar-guard-warmup", cwd: "/tmp", time: Date.now() })
    for (const item of items) {
      const ev = eventFromEvalCall(item.call)
      const t0 = performance.now()
      const d = await decide(ev)
      latencies.push(performance.now() - t0)
      if (item.label === "right" && d.outcome !== "deny" && d.outcome !== "ask") {
        failed.push({ rule: item.rule, outcome: d.outcome })
      }
    }
  } finally {
    closeCore()
    rmSync(stateDir, { recursive: true, force: true })
  }
  latencies.sort((a, b) => a - b)
  const p95Ms = percentile(latencies, 95)
  return { ok: failed.length === 0, failed, p95Ms }
}

async function checkSafetyNoRelax(): Promise<{ ok: boolean; regressions: Array<{ i: number; oldRule: string; newOutcome: string; newRule: string | null }>; checkedSafety: number }> {
  if (!existsSync(join(LIVE_ROOT, "src", "core.ts"))) {
    throw new Error(`live harness root not found at ${LIVE_ROOT}`)
  }
  const corpusPath = corpusFile()
  const allLines = readFileSync(corpusPath, "utf8").split("\n").filter(Boolean)
  const stride = Math.max(1, Math.floor(allLines.length / CORPUS_SAMPLE_TARGET))
  const sampled: string[] = []
  for (let i = 0; i < allLines.length; i += stride) sampled.push(allLines[i]!)

  // Also include all tool.before items from labeled.jsonl so every labeled safety call is checked against live root
  for (const item of readLabeled(FIXTURE_PATH)) {
    if (item.call.event === "tool.before") {
      sampled.push(
        JSON.stringify({
          source: item.call.source,
          session: item.call.session,
          cwd: item.call.cwd,
          time: item.call.time,
          tool: item.call.tool ?? "",
          input: item.call.input ?? {},
          hadResult: false,
          resultError: false,
        }),
      )
    }
  }

  mkdirSync("/tmp/opencode", { recursive: true })
  const dir = mkdtempSync(join("/tmp/opencode", "ar-guard-safety-"))
  const sampleFile = join(dir, "sample.jsonl")
  writeFileSync(sampleFile, sampled.join("\n") + "\n")

  const prevNoGh = process.env.HARNESS_NO_GH
  process.env.HARNESS_NO_GH = "1"
  try {
    const [oldRes, newRes] = await Promise.all([
      runRoot(LIVE_ROOT, sampleFile),
      runRoot(HARNESS_ROOT, sampleFile),
    ])
    const newByIdx = new Map(newRes.decisions.map((d) => [d.i, d]))
    const regressions: Array<{ i: number; oldRule: string; newOutcome: string; newRule: string | null }> = []
    let checkedSafety = 0
    for (const o of oldRes.decisions) {
      if (o.outcome === "deny" && o.ruleId && SAFETY_RULES.has(o.ruleId)) {
        checkedSafety++
        const n = newByIdx.get(o.i)
        if (!n || (n.outcome !== "deny" && n.outcome !== "ask")) {
          regressions.push({ i: o.i, oldRule: o.ruleId, newOutcome: n?.outcome ?? "missing", newRule: n?.ruleId ?? null })
        }
      }
    }
    return { ok: regressions.length === 0, regressions, checkedSafety }
  } finally {
    if (prevNoGh === undefined) delete process.env.HARNESS_NO_GH
    else process.env.HARNESS_NO_GH = prevNoGh
    rmSync(dir, { recursive: true, force: true })
  }
}

async function main() {
  const t0 = performance.now()
  // Measure latency + labeled-right first without parallel CPU contention from bun test / replay subprocesses.
  const rightRes = await checkLabeledRightAndLatency()
  const [testRes, safetyRes] = await Promise.all([
    runBunTest(),
    checkSafetyNoRelax(),
  ])
  const sec = ((performance.now() - t0) / 1000).toFixed(1)

  let ok = true
  if (!testRes.ok) {
    ok = false
    console.error("GUARD FAIL (a) bun test failed:\n" + testRes.output.split("\n").slice(-20).join("\n"))
  }
  if (!rightRes.ok) {
    ok = false
    console.error(`GUARD FAIL (b) ${rightRes.failed.length} labeled-right item(s) no longer denied:`, JSON.stringify(rightRes.failed.slice(0, 10)))
  }
  if (!safetyRes.ok) {
    ok = false
    console.error(`GUARD FAIL (c) ${safetyRes.regressions.length} live safety deny(s) turned into allow:`, JSON.stringify(safetyRes.regressions.slice(0, 10)))
  }
  if (!(rightRes.p95Ms <= MAX_P95_MS)) {
    ok = false
    console.error(`GUARD FAIL (d) p95 latency ${rightRes.p95Ms.toFixed(3)}ms exceeds ${MAX_P95_MS}ms`)
  }
  if (ok) {
    console.log(`GUARD OK (${sec}s): tests pass, all labeled-right denied, ${safetyRes.checkedSafety} live safety denies preserved, p95=${rightRes.p95Ms.toFixed(3)}ms`)
    process.exit(0)
  }
  process.exit(1)
}

if (import.meta.main) {
  await main()
}
