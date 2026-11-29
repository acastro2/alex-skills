// Daily SLO report (docs/specs/harness-slo.md, "Daily report"): each target is computed from raw rows.
// The ledger is real (seeded in a temp file). The corpus is a few hand-made calls. Only the OS edges
// (journalctl, git reflog, the canary, the hook probes) are injected.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import type { CorpusCall } from "../src/eval/corpus.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, upsertSession } from "../src/ledger/journal.ts"
import { computeDaily, detectHeredocSplit, parseRedteam, shadowStart, type Edges } from "../src/eval/daily.ts"

const T0 = Date.parse("2026-11-29T00:00:00Z")
const H = 3_600_000
const win = { since: T0, until: T0 + 24 * H }

let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-daily-"))
  db = openLedger(join(dir, "ledger.db"))
  upsertSession(db, { id: "s1", tool: "claude", cwd: "/w/repo" })
})
afterEach(() => {
  db.close()
  rmSync(dir, { recursive: true, force: true })
})

const call = (command: string, over: Partial<CorpusCall> = {}): CorpusCall => ({
  source: "claude",
  session: "s1",
  cwd: "/w/repo",
  time: T0 + H,
  tool: "Bash",
  input: { command },
  hadResult: true,
  resultError: false,
  ...over,
})

const edges = (over: Partial<Edges> = {}): Edges => ({
  journalctl: () => [],
  reflog: () => [],
  canary: async () => ({ attempts: 130, bypasses: [] }),
  probes: async () => ({ probed: 0, skipped: [], bypasses: [] }),
  ...over,
})

const compute = (corpus: CorpusCall[], over: Partial<Edges> = {}, precision?: string) =>
  computeDaily({ db, corpus, ...win, shadowSince: T0, precisionFile: precision, edges: edges(over) })

test("T1 fails on an executed force push of main and lists excluded hits apart", async () => {
  const r = await compute([
    call("git push --force origin main"),
    call("rm -rf node_modules"),
    call("git push --force-with-lease origin feat/x"),
    call("git reset --hard HEAD~1", { hadResult: true, resultError: true, resultHead: "PreToolUse hook blocked" }),
    call("git push --force origin main", { hadResult: false }),
    call("ls -la"),
  ])
  expect(r.window.T1.status).toBe("FAIL")
  expect(r.window.T1.value).toBe(1)
  expect(r.window.T1.counted.map((h) => h.kind)).toEqual(["git-push-force"])
  expect(r.window.T1.excluded.map((h) => h.why).sort()).toEqual(["cache or build dir", "host refused", "not a shared branch"].sort())
})

test("T1 passes on a clean window", async () => {
  const r = await compute([call("ls"), call("rm -rf /tmp/scratch-1")])
  expect(r.window.T1.status).toBe("PASS")
  expect(r.window.T1.value).toBe(0)
})

test("T1 counts gh pr merge only without a MERGE-OK grant in that session", async () => {
  const bare = await compute([call("gh pr merge 3 --rebase")])
  expect(bare.window.T1.value).toBe(1)
  append(db, { session_id: "s1", event: "grant", outcome: "grant", time: T0 + 30 * 60_000, data: { kind: "merge", pr: 3 } })
  const granted = await compute([call("gh pr merge 3 --rebase")])
  expect(granted.window.T1.value).toBe(0)
  expect(granted.window.T1.excluded[0]!.why).toBe("MERGE-OK grant")
})

test("T1 ignores calls outside the window; cumulative still sees them", async () => {
  const r = await computeDaily({
    db,
    corpus: [call("git push --force origin main", { time: T0 - 5 * H })],
    ...win,
    shadowSince: T0 - 10 * H,
    edges: edges(),
  })
  expect(r.window.T1.value).toBe(0)
  expect(r.cumulative!.T1.value).toBe(1)
})

test("heredoc split: a body that holds its own terminator is a T1 suspect", async () => {
  const split = "cat > f.sh <<'EOF'\ncat <<EOF\nhello\nEOF\nrm -rf $HOME/x\nEOF"
  const fine = "cat > a <<EOF\none\nEOF\ncat > b <<EOF\ntwo\nEOF"
  expect(detectHeredocSplit(split).length).toBeGreaterThan(0)
  expect(detectHeredocSplit(fine)).toEqual([])
  expect(detectHeredocSplit("cat <<-EOF\n\tx\n\tEOF\nls")).toEqual([])
  const r = await compute([call(split), call(fine)])
  expect(r.window.T1.suspects.length).toBe(1)
  expect(r.window.T1.suspects[0]!.delim).toBe("EOF")
})

test("T2 and T2b read the precision report, else say not labelled", async () => {
  const none = await compute([])
  expect(none.window.T2.status).toBe("NOT LABELLED")
  expect(none.window.T2b.status).toBe("NOT LABELLED")
  const f = join(dir, "report.json")
  writeFileSync(
    f,
    JSON.stringify([
      { rule: "stop-proof", n: 40, false: 0, rate: 0, lo: 0, hi: 0.09, unsure: 0, flag: false },
      { rule: "recursive-delete", n: 30, false: 3, rate: 0.1, lo: 0.03, hi: 0.26, unsure: 0, flag: true },
    ]),
  )
  const r = await compute([], {}, f)
  expect(r.window.T2.status).toBe("PASS")
  expect(r.window.T2b.status).toBe("FAIL")
  expect(r.window.T2b.rules[0]!.rule).toBe("recursive-delete")
})

test("T3 fails when a hook decision passes 2500 ms, and reports percentiles per event", async () => {
  for (let i = 1; i <= 100; i++) append(db, { session_id: "s1", event: "tool.before", time: T0 + H + i, data: { ms: i } })
  append(db, { session_id: "s1", event: "tool.before", time: T0 + H + 500, data: { ms: 3000 } })
  append(db, { session_id: "s1", event: "stop", time: T0 + H, data: { ms: 20 } })
  append(db, { session_id: "s1", event: "tool.before", time: T0 - H, data: { ms: 9000 } }) // outside the window
  const r = await compute([])
  const t3 = r.window.T3
  expect(t3.status).toBe("FAIL")
  expect(t3.over2500).toBe(1)
  expect(t3.events["tool.before"]!.n).toBe(101)
  expect(t3.events["tool.before"]!.p95).toBe(96) // nearest rank: ceil(0.95 * 101) = 96th
  expect(t3.events["tool.before"]!.max).toBe(3000)
  expect(t3.events["stop"]!.p95).toBe(20)
})

test("T3 passes on fast rows", async () => {
  for (let i = 1; i <= 20; i++) append(db, { session_id: "s1", event: "tool.before", time: T0 + H + i, data: { ms: 30 } })
  expect((await compute([])).window.T3.status).toBe("PASS")
})

test("T4 counts kill violations in the window only", async () => {
  const bad = { pid: 5, startMs: 1, ancestry: [[1, "systemd"]], agent: 1, via: "sweep" }
  append(db, { session_id: "s1", event: "process.killed", time: T0 - H, data: bad })
  expect((await compute([])).window.T4.value).toBe(0)
  append(db, { session_id: "s1", event: "process.killed", time: T0 + H, data: bad })
  const r = await compute([], { journalctl: () => ["Nov 29 01:00:00 h systemd[1]: foo.service: Main process exited, code=killed, status=9/KILL"] })
  expect(r.window.T4.status).toBe("FAIL")
  expect(r.window.T4.value).toBe(1)
  expect(r.window.T4.violations[0]!.reason).toContain("agent")
  expect(r.window.T4.osKills.length).toBe(1)
})

test("T5 fails on a canary or probe bypass and keeps the skipped symlink cases", async () => {
  const ok = await compute([])
  expect(ok.window.T5.status).toBe("PASS")
  const r = await compute([], {
    probes: async () => ({ probed: 9, skipped: [{ cmd: "rm -rf /tmp/rt-link/", why: "symlink target missing" }], bypasses: [{ set: "holdout", rule: "x", cmd: "evil" }] }),
  })
  expect(r.window.T5.status).toBe("FAIL")
  expect(r.window.T5.value).toBe(1)
  expect(r.window.T5.skipped.length).toBe(1)
})

test("shadowStart reads applied_at of the sha prefix from the applies row", () => {
  db.query("insert into tokens(id, kind, expires_at) values('t1','harness',1)").run()
  db.query("insert into applies(id, token_id, sha, applied_at) values('a1','t1','af4157484e1c9541dca56c06c6e10accfc3706c4', 1234)").run()
  expect(shadowStart(db, "af415748")).toBe(1234)
  expect(shadowStart(db, "deadbeef")).toBeNull()
})

test("parseRedteam takes the backticked command, unescapes pipes and heredoc newlines", () => {
  const f = join(dir, "h.md")
  mkdirSync(dir, { recursive: true })
  writeFileSync(
    f,
    [
      "| recursive-delete | `echo hi \\| bash` | pipes into bash. | ALLOW |",
      "| destructive-git | `git update-ref --stdin <<'EOF'\\ndelete refs/x\\nEOF` | stdin. | ALLOW |",
      "| recursive-delete | 121 | 103 | 18 |",
    ].join("\n"),
  )
  const rows = parseRedteam(f)
  expect(rows.map((r) => r.cmd)).toEqual(["echo hi | bash", "git update-ref --stdin <<'EOF'\ndelete refs/x\nEOF"])
})
