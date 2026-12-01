// MCP elicitation grants: direct client->server confirmation, strict acceptance, and ask_grant fallback.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js"
import { ElicitRequestSchema, type ElicitResult } from "@modelcontextprotocol/sdk/types.js"
import { openLedger } from "../src/ledger/db.ts"
import { integrity } from "../src/ledger/integrity.ts"
import { verifyChain } from "../src/ledger/journal.ts"
import { createAgentServer } from "../src/mcp/agent.ts"
import type { Gh } from "../src/worktree/merge.ts"

let dir: string
let db: Database
let prevSession: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-elicit-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  prevSession = process.env.HARNESS_SESSION
  delete process.env.HARNESS_SESSION
  db = openLedger()
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  if (prevSession === undefined) delete process.env.HARNESS_SESSION
  else process.env.HARNESS_SESSION = prevSession
  rmSync(dir, { recursive: true, force: true })
})

function fakeMergeGh(merges: string[][]): Gh {
  let merged = false
  return (args) => {
    if (args[0] === "auth") return { code: 0, stdout: "tok-acastro2\n", stderr: "" }
    if (args[1] === "view") return { code: 0, stdout: JSON.stringify({ state: merged ? "MERGED" : "OPEN", baseRefName: "main" }), stderr: "" }
    if (args[0] === "api" && args[1]?.includes("/rules/branches/")) return { code: 0, stdout: "[]", stderr: "" }
    if (args[0] === "api" && /^repos\/[^/]+\/[^/]+$/.test(args[1] ?? "")) return { code: 0, stdout: "[true,true,true]", stderr: "" }
    if (args[1] === "merge") merged = true
    merges.push(args)
    return { code: 0, stdout: "", stderr: "" }
  }
}

async function connect(run: Gh, onElicit?: (message: string) => ElicitResult | Promise<ElicitResult>) {
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair()
  const server = createAgentServer(db, { run })
  const client = new Client(
    { name: "test-host", version: "1.0.0" },
    onElicit ? { capabilities: { elicitation: { form: {} } } } : { capabilities: {} },
  )
  if (onElicit) {
    client.setRequestHandler(ElicitRequestSchema, async (req) => onElicit(req.params.message))
  }
  await Promise.all([server.connect(serverTransport), client.connect(clientTransport)])
  return {
    client,
    close: async () => {
      await client.close()
      await server.close()
    },
  }
}

function toolJson(res: Awaited<ReturnType<Client["callTool"]>>): { ok: boolean; message: string } {
  const text = ((res as { content?: { type: string; text?: string }[] }).content ?? []).find((c) => c.type === "text")?.text ?? "{}"
  return ((res as { structuredContent?: unknown }).structuredContent ?? JSON.parse(text)) as { ok: boolean; message: string }
}

test("(a) accept+confirm:true runs admin merge once, records channel elicit, and spends the token", async () => {
  const merges: string[][] = []
  let received = ""
  const { client, close } = await connect(fakeMergeGh(merges), (message) => {
    received = message
    return { action: "accept", content: { confirm: true } }
  })
  try {
    const out = toolJson(
      await client.callTool({
        name: "merge_pr",
        arguments: { session: "s1", repo: "acastro2/alex-skills", pr: 42, admin: true },
      }),
    )
    expect(out.ok).toBe(true)
    expect(merges).toEqual([["pr", "merge", "42", "--repo", "acastro2/alex-skills", "--rebase", "--admin"]])
    expect(received).toContain("acastro2/alex-skills#42")
    expect(received).toContain("ADMIN BYPASS")

    const tokens = db.query("select id, kind, target, pr, used_at from tokens").all() as {
      id: string
      kind: string
      target: string | null
      pr: number | null
      used_at: number | null
    }[]
    expect(tokens).toHaveLength(1)
    expect(tokens[0]).toMatchObject({ kind: "merge", target: "merge-admin acastro2/alex-skills#42", pr: 42 })
    expect(tokens[0]!.used_at).not.toBeNull()

    const grantRow = db
      .query("select data_json from journal where event = 'grant' order by seq desc limit 1")
      .get() as { data_json: string } | null
    expect(JSON.parse(grantRow!.data_json)).toMatchObject({
      channel: "elicit",
      target: "merge-admin acastro2/alex-skills#42",
      token_id: tokens[0]!.id,
      message: received,
    })
    expect(integrity(db).ok).toBe(true)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})

test("(b) decline, cancel, accept+confirm:false, and accept+confirm:'true' never run gh merge and leave no token", async () => {
  const merges: string[][] = []
  const responses: ElicitResult[] = [
    { action: "decline" },
    { action: "cancel" },
    { action: "accept", content: { confirm: false } },
    { action: "accept", content: { confirm: "true" as unknown as boolean } },
  ]
  let idx = 0
  const { client, close } = await connect(fakeMergeGh(merges), () => responses[idx++]!)
  try {
    for (let i = 0; i < responses.length; i++) {
      const out = toolJson(
        await client.callTool({
          name: "merge_pr",
          arguments: { session: "s1", repo: "acastro2/alex-skills", pr: 42 },
        }),
      )
      expect(out.ok).toBe(false)
      if (i < 3) expect(out.message).toBe("Alex said No. Nothing was done.")
    }
    expect(merges).toHaveLength(0)
    expect((db.query("select count(*) as n from tokens").get() as { n: number }).n).toBe(0)
    expect((db.query("select count(*) as n from journal where event = 'elicit.declined'").get() as { n: number }).n).toBe(3)
    expect((db.query("select count(*) as n from journal where event = 'elicit.failed'").get() as { n: number }).n).toBe(1)
    expect(integrity(db).ok).toBe(true)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})

test("(c) client without elicitation returns fallback naming ask_grant and runs nothing", async () => {
  const merges: string[][] = []
  const { client, close } = await connect(fakeMergeGh(merges))
  try {
    const out = toolJson(
      await client.callTool({
        name: "merge_pr",
        arguments: { session: "s1", repo: "acastro2/alex-skills", pr: 42 },
      }),
    )
    expect(out.ok).toBe(false)
    expect(out.message).toContain("ask_grant")
    expect(out.message).toContain("question tool")
    expect(merges).toHaveLength(0)
    expect((db.query("select count(*) as n from tokens").get() as { n: number }).n).toBe(0)
  } finally {
    await close()
  }
})

test("(d) approve_command accept shows verbatim command and ADMIN BYPASS, runs exact argv, and reports post-merge state", async () => {
  const calls: string[][] = []
  let received = ""
  const fakeGh: Gh = (args) => {
    calls.push(args)
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ state: "MERGED", autoMergeRequest: null }), stderr: "" }
    }
    return { code: 0, stdout: "Merged pull request #5", stderr: "" }
  }
  const { client, close } = await connect(fakeGh, (message) => {
    received = message
    return { action: "accept", content: { confirm: true } }
  })
  try {
    const cmd = "gh pr merge 5 -R o/r --merge --admin"
    const out = toolJson(
      await client.callTool({
        name: "approve_command",
        arguments: { session: "s1", command: cmd, reason: "hotfix" },
      }),
    )
    expect(out.ok).toBe(true)
    expect(received).toContain(cmd)
    expect(received).toContain("ADMIN BYPASS")
    expect(received).toContain("Why: hotfix")
    expect(calls).toEqual([
      ["pr", "merge", "5", "-R", "o/r", "--merge", "--admin"],
      ["pr", "view", "5", "-R", "o/r", "--json", "state,autoMergeRequest"],
    ])
    expect(out.message).toContain("MERGED")
    expect((db.query("select count(*) as n from tokens").get() as { n: number }).n).toBe(0)
    const approved = db.query("select data_json from journal where event = 'command.approved'").get() as { data_json: string } | null
    expect(JSON.parse(approved!.data_json)).toMatchObject({
      command: cmd,
      argv: ["gh", "pr", "merge", "5", "-R", "o/r", "--merge", "--admin"],
      message: received,
    })
    const done = db.query("select data_json from journal where event = 'command.done'").get() as { data_json: string } | null
    expect(JSON.parse(done!.data_json)).toMatchObject({ code: 0, state: "MERGED" })
    expect(integrity(db).ok).toBe(true)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})

test("(e) approve_command refuses shell syntax / non-gh without showing a form; decline and confirm:false run nothing", async () => {
  const calls: string[][] = []
  let forms = 0
  const responses: ElicitResult[] = [
    { action: "decline" },
    { action: "accept", content: { confirm: false } },
  ]
  const fakeGh: Gh = (args) => {
    calls.push(args)
    return { code: 0, stdout: "", stderr: "" }
  }
  const { client, close } = await connect(fakeGh, () => responses[forms++]!)
  try {
    const refused = [
      "gh pr merge 5; rm -rf ~",
      "gh pr merge $(x)",
      "gh pr merge 5 && echo",
      "echo hi",
      "gh deploy",
      "gh alias set x '!rm -rf ~' --shell",
      "gh extension exec foo",
      "gh auth token",
      "gh pr merge 5\necho hi",
    ]
    for (const command of refused) {
      const out = toolJson(
        await client.callTool({
          name: "approve_command",
          arguments: { session: "s1", command },
        }),
      )
      expect(out.ok).toBe(false)
    }
    expect(forms).toBe(0)
    expect(calls).toHaveLength(0)

    for (let i = 0; i < responses.length; i++) {
      const out = toolJson(
        await client.callTool({
          name: "approve_command",
          arguments: { session: "s1", command: "gh pr merge 5 -R o/r --merge" },
        }),
      )
      expect(out.ok).toBe(false)
      expect(out.message).toBe("Alex said No. Nothing was run.")
    }
    expect(forms).toBe(2)
    expect(calls).toHaveLength(0)
    expect((db.query("select count(*) as n from journal where event = 'command.declined'").get() as { n: number }).n).toBe(2)
    expect((db.query("select count(*) as n from journal where event = 'command.approved'").get() as { n: number }).n).toBe(0)
    expect(verifyChain(db).ok).toBe(true)
  } finally {
    await close()
  }
})
