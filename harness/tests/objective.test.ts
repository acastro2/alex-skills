// Workstream objective (decided with Alex 2026-11-28): every reply opens with the objective and the current step.
// Seams: openLedger (migration), workstreamUpdate and renderLive (ledger and handoff), decide() (prompt, session.start and
// stop events), buildSnapshot (dashboard). Every test uses a temp HARNESS_STATE_DIR.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { Database } from "bun:sqlite"
import { mkdtempSync, readFileSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { closeCore, decide } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { append, verifyChain } from "../src/ledger/journal.ts"
import { RULES } from "../src/ledger/registry.ts"
import { buildSnapshot } from "../src/serve/snapshot.ts"
import { STOP_CHECKS } from "../src/policies/table.ts"
import { renderLive } from "../src/worktree/handoff.ts"
import { workstreamUpdate } from "../src/worktree/lifecycle.ts"
import type { HarnessEvent } from "../src/types.ts"

let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-objective-"))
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
  delete process.env.HARNESS_DISABLE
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
const prompt = (over: Partial<HarnessEvent> = {}) => decide(ev({ event: "prompt", prompt: "go", ...over }))
const stop = (reply: string, over: Partial<HarnessEvent> = {}) => decide(ev({ event: "stop", reply, ...over }))
const OBJ = "Ship the objective line"
const columns = (d: Database) => (d.query("pragma table_info(workstreams)").all() as { name: string }[]).map((c) => c.name)

describe("ledger migration", () => {
  const oldLedger = (path: string) => {
    // A ledger as it was before the change: migration 001 only, schema_version 1.
    const old = new Database(path, { create: true })
    old.exec(readFileSync(join(import.meta.dir, "..", "src", "ledger", "migrations", "001_init.sql"), "utf8"))
    old.query("insert into schema_meta(key, value) values('schema_version', '1')").run()
    old.query("insert into workstreams(id, owner_session_id, repo, title, state, updated_at) values('w-old', null, 'r', 'Old', 'active', 1)").run()
    append(old, { session_id: null, event: "tool.before", time: 1000 })
    old.close()
  }

  test("an old ledger upgrades: objective column added, old rows and the journal chain kept", () => {
    const path = join(dir, "old.db")
    oldLedger(path)
    const up = openLedger(path)
    try {
      expect(columns(up)).toContain("objective")
      expect(up.query("select title, objective from workstreams where id = 'w-old'").get()).toEqual({ title: "Old", objective: null })
      expect(verifyChain(up)).toEqual({ ok: true })
      append(up, { session_id: null, event: "tool.before", time: 2000 })
      expect(verifyChain(up)).toEqual({ ok: true })
    } finally {
      up.close()
    }
  })

  test("the migration is idempotent: a ledger that has the column but still says version 1 opens", () => {
    const path = join(dir, "twice.db")
    oldLedger(path)
    openLedger(path).close()
    const raw = new Database(path)
    raw.query("update schema_meta set value = '1' where key = 'schema_version'").run()
    raw.close()
    const again = openLedger(path)
    try {
      expect(columns(again).filter((c) => c === "objective")).toHaveLength(1)
      expect(again.query("select value from schema_meta where key = 'schema_version'").get()).toEqual({ value: "2" })
    } finally {
      again.close()
    }
  })
})

describe("workstream_update objective", () => {
  test("sets the objective, keeps it when a later update leaves it out, and returns it", () => {
    const a = workstreamUpdate(db, { session: "s1", objective: OBJ })
    expect(a.objective).toBe(OBJ)
    const b = workstreamUpdate(db, { session: "s1", state: "blocked" })
    expect(b.objective).toBe(OBJ)
    const c = workstreamUpdate(db, { session: "s1", objective: "Changed" })
    expect(c.objective).toBe("Changed")
    expect(db.query("select objective from workstreams where id = ?").get(a.id)).toEqual({ objective: "Changed" })
  })

  test("more than 200 characters, or an empty text, is an error and changes nothing", () => {
    const a = workstreamUpdate(db, { session: "s1", objective: OBJ })
    expect(() => workstreamUpdate(db, { session: "s1", objective: "x".repeat(201) })).toThrow("objective")
    expect(() => workstreamUpdate(db, { session: "s1", objective: "   " })).toThrow("objective")
    expect(workstreamUpdate(db, { session: "s1", objective: "y".repeat(200) }).objective).toHaveLength(200)
    expect(a.id).toBeTruthy()
  })
})

describe("workstream_update over MCP", () => {
  test("the tool lists `objective` (200 chars max) and stores it; a longer one is a tool error", async () => {
    const { Client } = await import("@modelcontextprotocol/sdk/client/index.js")
    const { StdioClientTransport } = await import("@modelcontextprotocol/sdk/client/stdio.js")
    const client = new Client({ name: "objective-test", version: "1.0.0" })
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [join(import.meta.dir, "..", "src", "mcp", "agent.ts")],
        env: { HARNESS_STATE_DIR: dir, HARNESS_SESSION: "mcp-obj", PATH: process.env.PATH ?? "" },
        stderr: "ignore",
      }),
    )
    try {
      const tool = (await client.listTools()).tools.find((t) => t.name === "workstream_update")!
      expect((tool.inputSchema.properties as any).objective).toMatchObject({ type: "string", maxLength: 200 })
      expect(tool.description).toContain("objective")
      const ok = (await client.callTool({ name: "workstream_update", arguments: { objective: OBJ } })) as any
      expect(ok.structuredContent.objective).toBe(OBJ)
      const bad = (await client.callTool({ name: "workstream_update", arguments: { objective: "x".repeat(201) } })) as any
      expect(bad.isError).toBe(true)
      expect(bad.content[0].text).toContain("objective")
    } finally {
      await client.close()
    }
  })
})

describe("live handoff", () => {
  test("shows `- Objective: ...` under each entry that has one", () => {
    db.query("insert into sessions(id, tool, repo, started_at) values('s1', 'claude', '/main', 1), ('s2', 'claude', '/main', 1)").run()
    workstreamUpdate(db, { session: "s1", title: "Alpha", objective: OBJ })
    workstreamUpdate(db, { session: "s2", title: "Beta" })
    const md = renderLive(db, "/main")
    const alpha = md.split("## ").find((s) => s.startsWith("Alpha"))!
    const beta = md.split("## ").find((s) => s.startsWith("Beta"))!
    expect(alpha).toContain(`- Objective: ${OBJ}`)
    expect(beta).not.toContain("- Objective:")
  })
})

describe("prompt inject", () => {
  const LINE = (o: string) => `Workstream objective: ${o}`
  const NONE = "Workstream has no objective: set it with workstream_update (objective)."

  test("an open workstream with an objective adds one line", async () => {
    workstreamUpdate(db, { session: "s1", objective: OBJ })
    const d = await prompt()
    expect(d.context).toContain(LINE(OBJ))
    expect(d.context!.split("\n").filter((l) => l.startsWith("Workstream"))).toHaveLength(1)
  })

  test("an open workstream with no objective gets the set-it line", async () => {
    workstreamUpdate(db, { session: "s1", title: "No goal yet" })
    const d = await prompt()
    expect(d.context).toContain(NONE)
  })

  test("no workstream: nothing is injected", async () => {
    const d = await prompt()
    expect(d.context ?? "").not.toContain("Workstream")
  })

  test("a done workstream does not count, and the newest open one wins", async () => {
    workstreamUpdate(db, { session: "s1", objective: "Old one", state: "done" })
    expect((await prompt()).context ?? "").not.toContain("Workstream")
    db.query("update workstreams set updated_at = 1").run()
    workstreamUpdate(db, { session: "s1", workstreamId: undefined, objective: "New one" })
    const d = await prompt()
    expect(d.context).toContain(LINE("New one"))
  })

  test("the kill switch silences it", async () => {
    workstreamUpdate(db, { session: "s1", objective: OBJ })
    db.query("insert into schema_meta(key, value) values('harness_off', '1') on conflict(key) do update set value = '1'").run()
    expect((await prompt()).context ?? "").not.toContain("Workstream")
  })

  test("after a compaction the restored state carries the objective", async () => {
    workstreamUpdate(db, { session: "s1", objective: OBJ })
    const d = await decide(ev({ event: "session.start", source: "compact" }))
    expect(d.context).toContain(LINE(OBJ))
  })
})

describe("stop-objective", () => {
  const MSG = "Open the reply with `**Objective:** <the objective>. **Now:** <current step>`."
  const open = () => workstreamUpdate(db, { session: "s1", objective: OBJ })

  test("is registered: stop event, enforce, and a stop check owns it", () => {
    const r = RULES.find((x) => x.id === "stop-objective")
    expect([r?.event, r?.default_mode]).toEqual(["stop", "enforce"])
    expect(STOP_CHECKS.some((c) => c.rules.includes("stop-objective"))).toBe(true)
  })

  test("a reply that opens with Objective and Now on one line passes", async () => {
    open()
    await prompt()
    const d = await stop(`**Objective:** ${OBJ}. **Now:** writing tests.\n\nDetails.`)
    expect(d.outcome).toBe("allow")
  })

  test("Now on the second line passes", async () => {
    open()
    await prompt()
    const d = await stop(`**Objective:** ${OBJ}\n**Now:** writing tests.\nDetails.`)
    expect(d.outcome).toBe("allow")
  })

  test("a reply with no opening is sent back with the fixed message", async () => {
    open()
    await prompt()
    const d = await stop("All done.")
    expect(d.outcome).toBe("deny")
    expect(d.ruleId).toBe("stop-objective")
    expect(d.message).toContain(MSG)
  })

  test("Objective with no Now, an empty Objective, or an Objective that is not first are sent back", async () => {
    open()
    for (const bad of [`**Objective:** ${OBJ}.\nDetails.`, "**Objective:** \n**Now:** x", `Hi.\n**Objective:** ${OBJ}. **Now:** x`, `**Objective:** ${OBJ}\n\n**Now:** x`]) {
      db.query("delete from journal where event = 'stop.sendback'").run()
      await prompt()
      const d = await stop(bad)
      expect([bad, d.ruleId]).toEqual([bad, "stop-objective"])
    }
  })

  test("no open workstream, or only a done one: skipped", async () => {
    await prompt()
    expect((await stop("All done.")).outcome).toBe("allow")
    workstreamUpdate(db, { session: "s1", objective: OBJ, state: "done" })
    await prompt()
    expect((await stop("All done again.")).outcome).toBe("allow")
  })

  test("a worker session is skipped: it reports to the parent", async () => {
    workstreamUpdate(db, { session: "w1", objective: OBJ })
    await decide(ev({ event: "prompt", prompt: "go", session: "w1", parentSession: "s1" }))
    const d = await stop("Done.", { session: "w1", parentSession: "s1" })
    expect(d.outcome).toBe("allow")
  })

  test("a turn that only asks a question with the question tool is skipped", async () => {
    open()
    await prompt()
    await decide(ev({ event: "tool.before", toolName: "question", input: { questions: [{ question: "Which?", options: [{ label: "a" }, { label: "b" }] }] } }))
    expect((await stop("")).outcome).toBe("allow")
    // text with it is still a reply: it must open right
    await prompt()
    await decide(ev({ event: "tool.before", toolName: "question", input: { questions: [{ question: "Which?", options: [{ label: "a" }, { label: "b" }] }] } }))
    expect((await stop("Here is the status.")).ruleId).toBe("stop-objective")
  })

  test("sends back at most once per turn: the same bad reply passes the second time", async () => {
    open()
    await prompt()
    const first = await stop("All done.")
    expect(first.ruleId).toBe("stop-objective")
    const second = await stop("All done.", { stopActive: true })
    expect(second.outcome).toBe("allow")
    expect(db.query("select count(*) n from journal where event = 'stop.sendback' and rule_id = 'stop-objective'").get()).toEqual({ n: 1 })
    // a new turn is checked again
    await prompt()
    expect((await stop("All done.")).ruleId).toBe("stop-objective")
  })

  test("HARNESS_DISABLE=stop-objective switches it off", async () => {
    open()
    process.env.HARNESS_DISABLE = "stop-objective"
    await prompt()
    expect((await stop("All done.")).outcome).toBe("allow")
  })

  test("the check is a pure text check and costs under 5 ms", async () => {
    open()
    await prompt()
    const { objectiveCheck } = await import("../src/policies/objective.ts")
    const env = { db, ev: ev({ event: "stop", reply: "All done." }), turn: 1 }
    objectiveCheck(env, "All done.", false)
    const t0 = performance.now()
    for (let i = 0; i < 100; i++) objectiveCheck(env, "All done.", false)
    expect((performance.now() - t0) / 100).toBeLessThan(5)
  })
})

describe("dashboard", () => {
  test("each live session row carries the objective of its latest open workstream", () => {
    db.query("insert into sessions(id, tool, repo, started_at) values('s1', 'claude', 'r', ?), ('s2', 'claude', 'r', ?)").run(Date.now() - 1000, Date.now() - 1000)
    append(db, { session_id: "s1", event: "prompt", turn: 1, prompt_text: "go" })
    append(db, { session_id: "s2", event: "prompt", turn: 1, prompt_text: "go" })
    workstreamUpdate(db, { session: "s1", objective: OBJ })
    workstreamUpdate(db, { session: "s2", title: "No objective" })
    const rows = buildSnapshot(db).views.sessions
    expect(rows.find((s) => s.id === "s1")?.objective).toBe(OBJ)
    expect(rows.find((s) => s.id === "s2")?.objective).toBeNull()
  })

  test("the Needs-you strip shows the objective of a session that waits on Alex", () => {
    db.query("insert into sessions(id, tool, repo, started_at) values('s1', 'claude', 'r', ?)").run(Date.now() - 1000)
    append(db, { session_id: "s1", event: "prompt", turn: 1, prompt_text: "go" })
    workstreamUpdate(db, { session: "s1", objective: OBJ })
    append(db, { session_id: "s1", event: "question.asked", turn: 1, data: { tool: "question", questions: [{ question: "Which?", options: [{ label: "a" }] }] } })
    const q = buildSnapshot(db).attention.find((a) => a.view === "inbox")
    expect(q?.detail).toContain(`Objective: ${OBJ}`)
  })
})
