import { afterEach, beforeEach, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string
let prevStateDir: string | undefined
let prevDisable: string | undefined

beforeEach(() => {
  prevStateDir = process.env.HARNESS_STATE_DIR
  prevDisable = process.env.HARNESS_DISABLE
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-poll-loop-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
})

afterEach(() => {
  closeCore()
  if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
  else process.env.HARNESS_STATE_DIR = prevStateDir
  if (prevDisable === undefined) delete process.env.HARNESS_DISABLE
  else process.env.HARNESS_DISABLE = prevDisable
  rmSync(dir, { recursive: true, force: true })
})

const shellEv = (
  command: string,
  opts: {
    session?: string
    parentSession?: string | null
    agentId?: string
    time?: number
    background?: boolean
    run_in_background?: boolean
  } = {},
): HarnessEvent => {
  const input: Record<string, unknown> = { cwd: "/tmp/opencode", command }
  if (opts.background !== undefined) input.background = opts.background
  if (opts.run_in_background !== undefined) input.run_in_background = opts.run_in_background
  const ev: HarnessEvent & { agentId?: string } = {
    v: 1,
    event: "tool.before",
    tool: "opencode",
    session: opts.session ?? "s-root",
    parentSession: opts.parentSession ?? null,
    cwd: "/tmp/opencode",
    time: opts.time ?? 1_700_000_000_000,
    toolName: "shell",
    input,
  }
  if (opts.agentId) ev.agentId = opts.agentId
  return ev
}

test("root session: 2 polls allowed, 3rd denied with babysitter in message, and poll: true journaled", async () => {
  const t0 = 1_700_000_000_000
  const d1 = await decide(shellEv("sleep 58", { time: t0 }))
  expect(d1.outcome).toBe("allow")

  const d2 = await decide(shellEv("gh run view 12345", { time: t0 + 60_000 }))
  expect(d2.outcome).toBe("allow")

  const d3 = await decide(shellEv("gh pr checks 5", { time: t0 + 120_000 }))
  expect(d3.outcome).toBe("deny")
  expect(d3.ruleId).toBe("poll-loop")
  expect(d3.message).toContain("babysitter")
  expect(d3.message).toContain("3 status checks in 10 min")

  const db = new Database(join(dir, "ledger.db"), { readonly: true })
  try {
    const rows = db
      .query("select data_json from journal where session_id = 's-root' and event = 'tool.before' order by seq")
      .all() as { data_json: string }[]
    expect(rows.length).toBe(3)
    for (const r of rows) expect(JSON.parse(r.data_json).poll).toBe(true)
  } finally {
    db.close()
  }
})

test("polls older than 10 min do not count toward the 3-poll limit", async () => {
  const t0 = 1_700_000_000_000
  expect((await decide(shellEv("git fetch origin", { time: t0 }))).outcome).toBe("allow")
  expect((await decide(shellEv("gh run list --limit 5", { time: t0 + 60_000 }))).outcome).toBe("allow")

  // After 10 min from both prior polls, both have expired so 2 new polls are allowed and the 3rd denies.
  const tLater = t0 + 11 * 60_000 + 1
  expect((await decide(shellEv("gh pr view 5 --json statusCheckRollup", { time: tLater }))).outcome).toBe("allow")
  expect((await decide(shellEv("gh api repos/o/r/actions/runs", { time: tLater + 10_000 }))).outcome).toBe("allow")

  const d3 = await decide(shellEv("gh api repos/o/r/commits/abc/check-runs", { time: tLater + 20_000 }))
  expect(d3.outcome).toBe("deny")
  expect(d3.ruleId).toBe("poll-loop")
})

test("worker sessions are not counted for regular polls (parentSession and Claude agentId)", async () => {
  const t0 = 1_700_000_000_000
  for (let i = 0; i < 4; i++) {
    const d = await decide(shellEv("gh run view 1", { session: "s-worker", parentSession: "s-root", time: t0 + i * 5_000 }))
    expect(d.outcome).toBe("allow")
  }
  for (let i = 0; i < 4; i++) {
    const d = await decide(shellEv("gh pr checks 5", { session: "s-root", agentId: "agent-sub-1", time: t0 + i * 5_000 }))
    expect(d.outcome).toBe("allow")
  }
  // Root session itself still has 0 polls counted after the Claude subagent ran 4 polls under the same session id.
  expect((await decide(shellEv("gh run view 1", { session: "s-root", time: t0 + 30_000 }))).outcome).toBe("allow")
  expect((await decide(shellEv("gh run view 1", { session: "s-root", time: t0 + 35_000 }))).outcome).toBe("allow")
})

test("loop with sleep >= 30 s denies on the 1st call (including workers)", async () => {
  const t0 = 1_700_000_000_000
  const dLong = await decide(shellEv("for i in 1 2 3; do sleep 58; gh run view 1; done", { session: "s-loop-1", time: t0 }))
  expect(dLong.outcome).toBe("deny")

  // 2 * 30 s = 60 s passes long-wait, so poll-loop must catch and deny it on the 1st call with babysitter.
  const dRoot = await decide(shellEv("for i in 1 2; do sleep 30; gh run view 1; done", { session: "s-loop-2", time: t0 }))
  expect(dRoot.outcome).toBe("deny")
  expect(dRoot.ruleId).toBe("poll-loop")
  expect(dRoot.message).toContain("babysitter")

  const dWorker = await decide(
    shellEv("for i in 1 2; do sleep 30; gh run view 1; done", { session: "s-loop-w", parentSession: "s-root", time: t0 }),
  )
  expect(dWorker.outcome).toBe("deny")
  expect(dWorker.ruleId).toBe("poll-loop")
})

test("background --watch is allowed; foreground --watch is denied by long-wait for all sessions", async () => {
  const t0 = 1_700_000_000_000
  expect((await decide(shellEv("gh pr checks 5 --watch", { background: true, time: t0 }))).outcome).toBe("allow")
  expect((await decide(shellEv("gh pr checks 5 --watch", { run_in_background: true, time: t0 + 1000 }))).outcome).toBe("allow")
  expect((await decide(shellEv("gh run watch 123", { background: true, time: t0 + 2000 }))).outcome).toBe("allow")

  for (const cmd of ["gh pr checks 5 --watch", "gh run watch 123", "watch ls"]) {
    const fgRoot = await decide(shellEv(cmd, { session: "s-fg-root", time: t0 }))
    expect(fgRoot.outcome).toBe("deny")
    expect(fgRoot.ruleId).toBe("long-wait")

    const fgWorker = await decide(shellEv(cmd, { session: "s-fg-worker", parentSession: "s-fg-root", time: t0 }))
    expect(fgWorker.outcome).toBe("deny")
    expect(fgWorker.ruleId).toBe("long-wait")
  }
})

test("plain gh pr view, non-GET gh api, and distinct curl URLs are not polls; repeated curl URL is a poll", async () => {
  const t0 = 1_700_000_000_000
  const nonPolls = [
    "gh pr view 5",
    "gh pr view 5 --json title,body",
    "gh pr view 5 -R owner/repo --json state,url",
    "gh api -X POST repos/o/r/actions/runs/1/rerun",
    "curl -s https://api.example.com/a",
    "curl -s https://api.example.com/b",
    "curl -s https://api.example.com/c",
  ]
  for (let i = 0; i < nonPolls.length; i++) {
    const d = await decide(shellEv(nonPolls[i]!, { session: "s-np", time: t0 + i * 1000 }))
    expect(d.outcome).toBe("allow")
  }

  // Repeating the same curl URL counts as a poll (first hit recorded above, next 2 polls ok, 3rd poll denies).
  expect((await decide(shellEv("curl -s https://api.example.com/a", { session: "s-np", time: t0 + 20_000 }))).outcome).toBe("allow")
  expect((await decide(shellEv("curl -s https://api.example.com/a", { session: "s-np", time: t0 + 25_000 }))).outcome).toBe("allow")
  const dDeny = await decide(shellEv("curl -s https://api.example.com/a", { session: "s-np", time: t0 + 30_000 }))
  expect(dDeny.outcome).toBe("deny")
  expect(dDeny.ruleId).toBe("poll-loop")
  expect(dDeny.message).toContain("babysitter")
})

test("git fetch with a rebase, push or cherry-pick is work, not a poll", async () => {
  const t0 = 1_700_000_000_000
  for (let k = 0; k < 4; k++) {
    const cmd = ["git fetch -q origin && git rebase origin/main", "git fetch -q origin; git push -q origin HEAD:main", "git fetch origin && git cherry-pick abc", "git fetch -q origin && git rebase -q origin/main"][k]!
    expect((await decide(shellEv(cmd, { time: t0 + k * 10_000 }))).outcome).toBe("allow")
  }
  // A fetch that only reads is still a poll.
  await decide(shellEv("git fetch origin && git status", { time: t0 + 50_000 }))
  await decide(shellEv("git fetch origin", { time: t0 + 60_000 }))
  expect((await decide(shellEv("git fetch origin && git log -1", { time: t0 + 70_000 }))).outcome).toBe("deny")
})
