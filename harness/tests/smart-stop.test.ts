import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import type { HarnessEvent } from "../src/types.ts"

const ANNOUNCED_MSG = "You said what you will do next but stopped. Do it now, in this turn."
const WAIT_OWN_MSG =
  "You stopped to wait on your own running work. Wait for it yourself (gh run watch, gh pr checks --watch, or a timed check of the worker), then go on."
const ASK_GO_MSG =
  "You asked Alex to say go. If the step is a gh write or a harness apply, call approve_command or harness_apply now: it asks him itself. Otherwise do it."
const SELF_DO_MSG =
  "You are waiting on Alex for something you may be able to do yourself. Check: if you can run it, read it, or send it through approve_command / harness_apply, do that now. Hand it to Alex only if it truly needs him (a sign-in, a review, or his decision), and say why."

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-smart-stop-"))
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
