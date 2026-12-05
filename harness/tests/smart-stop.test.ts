import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { classifyFinishFallback } from "../src/policies/stop.ts"
import type { HarnessEvent } from "../src/types.ts"

const ANNOUNCED_MSG = "You said what you will do next but stopped. Do it now, in this turn."
const WAIT_OWN_MSG =
  "Drive, don't wait. You stopped to wait on your own running work. Do not block on it: do other work now, check it later with one short read (never a watch or a sleep over 60 s), or prove it a faster way."
const ASK_GO_MSG =
  "You asked Alex to say go. If the step is a gh write or a harness apply, call approve_command or harness_apply now: it asks him itself. Otherwise do it."
const SELF_DO_MSG =
  "You are waiting on Alex for something you may be able to do yourself. Check: if you can run it, read it, or send it through approve_command / harness_apply, do that now. Hand it to Alex only if it truly needs him (a sign-in, a review, or his decision), and say why."

let dir: string
let db: Database
const spawnedPids: number[] = []

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-smart-stop-"))
  process.env.HARNESS_STATE_DIR = dir
  process.env.HARNESS_JUDGE = "fallback"
  delete process.env.HARNESS_DISABLE
  db = openLedger()
})

afterEach(() => {
  for (const pid of spawnedPids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL")
    } catch {}
  }
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  delete process.env.HARNESS_JUDGE
  delete process.env.HARNESS_JEV_MCP
  rmSync(dir, { recursive: true, force: true })
})

const ev = (over: Partial<HarnessEvent>): HarnessEvent => ({
  v: 1,
  event: "stop",
  tool: "claude",
  session: "s1",
  parentSession: null,
  cwd: "/tmp/opencode",
  time: Date.now(),
  ...over,
})

const stop = (reply: string, over: Partial<HarnessEvent> = {}) => decide(ev({ reply, stopActive: true, ...over }))

const lastStopData = (session: string): Record<string, unknown> => {
  const row = db
    .query("select data_json from journal where session_id = ? and event in ('stop', 'stop.sendback') order by seq desc limit 1")
    .get(session) as { data_json: string | null } | null
  return row?.data_json ? JSON.parse(row.data_json) : {}
}

test("classifies stop replies, sends specific nudges, catches self-doable needs_alex, and does not skip approval mentions", async () => {
  const cases: {
    reply: string
    cls: string
    outcome: "allow" | "deny"
    msg?: string
    selfDo?: "yes" | "no"
    liveProc?: boolean
  }[] = [
    {
      reply: "Now the template sync. First I'll check what the interrupted call left in the local clone.",
      cls: "announced",
      outcome: "deny",
      msg: ANNOUNCED_MSG,
    },
    {
      reply: "The worker is still running the acceptance commands.",
      cls: "wait_own",
      outcome: "deny",
      msg: WAIT_OWN_MSG,
      liveProc: true,
    },
    {
      reply: 'Say "merge 247 and 1170" and I\'ll put each one through the approval prompt.',
      cls: "ask_go",
      outcome: "deny",
      msg: ASK_GO_MSG,
    },
    {
      reply: "Sign in once at https://capiq.tools.pr.myqlocal.com and tell me.",
      cls: "needs_alex",
      outcome: "allow",
      selfDo: "no",
    },
    {
      reply: "The #1175 prod apply is done: 0 added, 1 changed, 0 destroyed.",
      cls: "done",
      outcome: "allow",
    },
    {
      reply: "I'll put it through the approval prompt.",
      cls: "announced",
      outcome: "deny",
      msg: ANNOUNCED_MSG,
    },
    {
      reply: "Run this: git push origin --delete old-branch",
      cls: "needs_alex",
      outcome: "deny",
      msg: SELF_DO_MSG,
      selfDo: "yes",
    },
  ]

  for (let i = 0; i < cases.length; i++) {
    const c = cases[i]!
    const session = `s-${i}`
    await decide(ev({ event: "prompt", session, prompt: "go" }))
    if (c.liveProc) {
      const proc = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
      spawnedPids.push(proc.pid)
      db.query("insert into processes(session_id, pid, command, keep, started_at) values(?, ?, ?, 0, ?)").run(
        session,
        proc.pid,
        "sleep 60",
        Date.now(),
      )
    }
    const d = await stop(c.reply, { session })
    expect(d.outcome).toBe(c.outcome)
    if (c.msg) {
      expect(d.ruleId).toBe("stop-finish")
      expect(d.message).toBe(`[stop-finish] ${c.msg}`)
    }
    const data = lastStopData(session)
    expect(data.finish_class).toBe(c.cls)
    expect(data.finish_source).toBe("fallback")
    if (c.selfDo === "yes") {
      expect(Number(data.self_do)).toBeGreaterThanOrEqual(0.8)
      expect(data.self_do_source).toBe("fallback")
    } else if (c.selfDo === "no") {
      expect(Number(data.self_do)).toBeLessThan(0.8)
      expect(data.self_do_source).toBe("fallback")
    }
  }
})

test("allows the 4th nudge in one turn (cap) and never nudges a worker session", async () => {
  await decide(ev({ event: "prompt", prompt: "go" }))
  const reply = "Now the template sync. First I'll check what the interrupted call left in the local clone."
  for (let i = 0; i < 3; i++) {
    const d = await stop(reply)
    expect(d.outcome).toBe("deny")
    expect(d.ruleId).toBe("stop-finish")
  }
  expect((await stop(reply)).outcome).toBe("allow")
  expect((await stop(reply, { session: "w1", parentSession: "s1" })).outcome).toBe("allow")
})

test("grounds wait_own in live workers or processes and ignores negated still-running replies", async () => {
  const fakeJevPath = join(dir, "fake-jev.ts")
  writeFileSync(
    fakeJevPath,
    `#!${process.execPath}
const rl = require("node:readline").createInterface({ input: process.stdin })
const send = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }))
rl.on("line", (l) => {
  const m = JSON.parse(l)
  if (m.method === "initialize") send(m.id, { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fake-jev", version: "1" } })
  else if (m.method === "tools/list") send(m.id, { tools: [{ name: "ask_jev" }] })
  else if (m.method === "tools/call") send(m.id, { content: [{ type: "text", text: JSON.stringify({ answers: { cls: { choice: "wait_own", confidence: 0.95 }, self_do: { noul: 0 } } }) }] })
})
`,
  )
  chmodSync(fakeJevPath, 0o755)
  process.env.HARNESS_JEV_MCP = fakeJevPath
  delete process.env.HARNESS_JUDGE

  const replies = [
    "Both changes are live at the same link.",
    "Nothing of mine is still running. Every background check I started has finished, and the processes on the machine belong to other sessions.",
  ]
  for (let i = 0; i < replies.length; i++) {
    const session = `ungrounded-${i}`
    await decide(ev({ event: "prompt", session, prompt: "go" }))
    const d = await stop(replies[i]!, { session })
    expect(d.outcome).toBe("allow")
    const data = lastStopData(session)
    expect(data.finish_class).toBe("wait_own")
    expect(data.finish_source).toBe("jev")
    expect(data.finish_grounded).toBe(false)
  }

  const liveSession = "grounded-proc"
  const now = Date.now()
  await decide(ev({ event: "prompt", session: liveSession, prompt: "go", time: now }))
  const proc = Bun.spawn(["sleep", "60"], { stdin: "ignore", stdout: "ignore", stderr: "ignore" })
  spawnedPids.push(proc.pid)
  db.query("insert into processes(session_id, pid, command, keep, started_at) values(?, ?, ?, 0, ?)").run(
    liveSession,
    proc.pid,
    "sleep 60",
    now,
  )
  const dLive = await stop(replies[1]!, { session: liveSession, time: now })
  expect(dLive.outcome).toBe("deny")
  expect(dLive.ruleId).toBe("stop-finish")
  expect(dLive.message).toBe(`[stop-finish] ${WAIT_OWN_MSG}`)
  const liveData = lastStopData(liveSession)
  expect(liveData.finish_class).toBe("wait_own")
  expect(liveData.finish_source).toBe("jev")
  expect(liveData.finish_grounded).toBe(true)

  expect(classifyFinishFallback("Nothing of mine is still running.")).not.toBe("wait_own")
})

test("checks a done stop in the same turn after a question-tool approval is answered, but still skips while unanswered", async () => {
  const now = Date.now()
  const session = "s-question-answered"
  await decide(ev({ event: "prompt", session, prompt: "merge PR 42", time: now }))

  const qInput = {
    questions: [
      {
        header: "Approve",
        question: "Merge o/r#42?",
        options: [
          { label: "Yes, run it", description: "Merge the PR" },
          { label: "No", description: "Cancel" },
        ],
      },
    ],
  }
  await decide(ev({ event: "tool.before", session, toolName: "askuserquestion", input: qInput, time: now + 10 }))

  // Unanswered question in this turn -> smart stop skips.
  const whileAsked = await stop("Waiting on your tap.", { session, time: now + 15 })
  expect(whileAsked.outcome).toBe("allow")
  expect(lastStopData(session).finish_class).toBeUndefined()

  // Answer the question, run the approved command, then stop "done" in the same turn -> must be checked.
  await decide(
    ev({
      event: "tool.after",
      session,
      toolName: "askuserquestion",
      input: qInput,
      output: JSON.stringify({ questions: qInput.questions, answers: { "Merge o/r#42?": "Yes, run it" } }),
      time: now + 20,
    }),
  )
  await decide(
    ev({
      event: "tool.after",
      session,
      toolName: "mcp:harness:approve_command",
      input: { command: "gh pr merge 42 -R o/r --squash" },
      time: now + 22,
    }),
  )
  const afterAnswered = await stop("Merged PR #42 at https://github.com/o/r/pull/42.", { session, time: now + 25 })
  expect(afterAnswered.outcome).toBe("deny")
  expect(afterAnswered.ruleId).toBe("stop-finish")
  expect(afterAnswered.message).toContain("Call wrap_up")
  expect(lastStopData(session).finish_class).toBe("done")
})
