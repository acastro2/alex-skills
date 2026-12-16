import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { append, prune, upsertSession } from "../src/ledger/journal.ts"
import { loadReadToken, loadSyncConfig, saveSyncConfig, syncConfigPath } from "../src/sync/config.ts"
import { syncOnce, syncStatus } from "../src/sync/client.ts"
import { validateBatch } from "../src/sync/protocol.ts"
import { authorizeMachine, authorizeRead, parseReadTokens, parseSyncTokens, sha256Hex } from "../cloud/src/auth.ts"
import { archiveGroups } from "../cloud/src/archive.ts"
import { fetchHistory, formatHistory, parseHistoryArgs } from "../src/sync/history.ts"

let dir: string
let db: Database
let oldConfigEnv: string | undefined

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-sync-"))
  process.env.HARNESS_STATE_DIR = dir
  oldConfigEnv = process.env.HARNESS_SYNC_CONFIG
  process.env.HARNESS_SYNC_CONFIG = join(dir, "sync.json")
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  upsertSession(db, { id: "s1", tool: "opencode", repo: "/repo", cwd: "/repo" })
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  if (oldConfigEnv === undefined) delete process.env.HARNESS_SYNC_CONFIG
  else process.env.HARNESS_SYNC_CONFIG = oldConfigEnv
  rmSync(dir, { recursive: true, force: true })
})

function outboxCounts(): { journal: number; state: number } {
  const rows = db.query("select kind, count(*) as n from sync_outbox group by kind").all() as Array<{ kind: string; n: number }>
  const m = new Map(rows.map((r) => [r.kind, Number(r.n)]))
  return { journal: m.get("journal") ?? 0, state: m.get("state") ?? 0 }
}

function fakeServer(opts: { failStatus?: number; failOnce?: boolean } = {}) {
  const calls: Array<{ url: string; auth: string | null; body: any }> = []
  let failed = false
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const body = JSON.parse(String(init?.body ?? "{}"))
    calls.push({ url: String(input), auth: new Headers(init?.headers).get("authorization"), body })
    if (opts.failOnce && !failed) {
      failed = true
      return new Response(JSON.stringify({ error: "temporary" }), { status: 500 })
    }
    if (opts.failStatus) {
      return new Response(JSON.stringify({ error: "journal gap: expected seq 2, got 5" }), { status: opts.failStatus })
    }
    const seqs = [
      ...body.journal.map((r: any) => Number(r.outbox_seq)),
      ...body.state.map((r: any) => Number(r.outbox_seq)),
    ]
    return new Response(
      JSON.stringify({
        ok: true,
        ack_seq: Math.max(0, ...seqs),
        journal_accepted: body.journal.length,
        journal_duplicates: 0,
        state_accepted: body.state.length,
        state_ignored: 0,
      }),
      { status: 200, headers: { "content-type": "application/json" } },
    )
  }) as typeof fetch
  return { calls, fetchImpl }
}

test("migration creates an outbox that survives journal prune and dedupes state changes", () => {
  append(db, { session_id: "s1", event: "prompt", time: 1, reason: "old" })
  append(db, { session_id: "s1", event: "prompt", time: 10_000, reason: "new" })
  expect(outboxCounts()).toEqual({ journal: 2, state: 1 })

  db.query("update sessions set ended_at = 100 where id = 's1'").run()
  expect(outboxCounts()).toEqual({ journal: 2, state: 1 })

  db.query("insert into sessions(id, tool, started_at) values('s2', 'claude', 1)").run()
  db.query("delete from sessions where id = 's2'").run()
  const del = db.query("select op, row_key from sync_outbox where table_name = 'sessions' order by seq desc limit 1").get() as { op: string; row_key: string }
  expect(del).toEqual({ op: "delete", row_key: "s2" })

  const pruned = prune(db, 5000, 10_000)
  expect(pruned).toBe(1)
  expect(db.query("select count(*) as n from journal").get()).toEqual({ n: 1 })
  const payload = db.query("select payload_json from sync_outbox where kind = 'journal' and row_key = '1'").get() as { payload_json: string }
  expect(JSON.parse(payload.payload_json).reason).toBe("old")
})

test("syncOnce pushes journal and state, drains the outbox, and returns status without the token", async () => {
  append(db, { session_id: "s1", event: "tool.before", outcome: "allow", time: 1000, data: { rule_id: "x" } })
  const cfg = { endpoint: "https://sync.example", ledger: "default", machine_id: "m_test", machine_name: "mac", token: "secret-token" }
  saveSyncConfig(cfg)
  expect(statSync(syncConfigPath()).mode & 0o777).toBe(0o600)
  expect(loadSyncConfig()?.token).toBe("secret-token")

  const server = fakeServer()
  const r = await syncOnce(db, { fetchImpl: server.fetchImpl, config: cfg })
  expect(r).toMatchObject({ ok: true, batches: 1, journal: 1, state: 1, remaining: 0 })
  expect(server.calls).toHaveLength(1)
  expect(server.calls[0]!.url).toBe("https://sync.example/v1/ledgers/default/ingest")
  expect(server.calls[0]!.auth).toBe("Bearer secret-token")
  expect(server.calls[0]!.body.journal[0].row_hash).toMatch(/^[0-9a-f]{64}$/)
  expect(server.calls[0]!.body.state[0]).toMatchObject({ table: "sessions", key: "s1", op: "upsert" })
  expect(server.calls[0]!.body.state[0].row).toMatchObject({ id: "s1", tool: "opencode" })
  expect(outboxCounts()).toEqual({ journal: 0, state: 0 })

  const status = syncStatus(db)
  expect(status.configured).toBe(true)
  expect(status.pending_journal).toBe(0)
  expect(JSON.stringify(status)).not.toContain("secret-token")

  const again = await syncOnce(db, { fetchImpl: server.fetchImpl, config: cfg })
  expect(again.batches).toBe(0)
  expect(server.calls).toHaveLength(1)
})

test("a failed push keeps the outbox and records the error; a retry succeeds", async () => {
  append(db, { session_id: "s1", event: "stop", time: 2000 })
  const cfg = { endpoint: "https://sync.example", ledger: "default", machine_id: "m_test", token: "tok" }
  const server = fakeServer({ failOnce: true })
  await expect(syncOnce(db, { fetchImpl: server.fetchImpl, config: cfg })).rejects.toThrow("temporary")
  expect(outboxCounts()).toEqual({ journal: 1, state: 1 })
  expect(syncStatus(db).last_error).toContain("temporary")

  const ok = await syncOnce(db, { fetchImpl: server.fetchImpl, config: cfg })
  expect(ok.remaining).toBe(0)
  expect(outboxCounts()).toEqual({ journal: 0, state: 0 })
  expect(syncStatus(db).last_error).toBe("")
})

test("a 409 gap stops the cursor and keeps rows for a later retry", async () => {
  append(db, { session_id: "s1", event: "stop", time: 3000 })
  const cfg = { endpoint: "https://sync.example", ledger: "default", machine_id: "m_test", token: "tok" }
  const server = fakeServer({ failStatus: 409 })
  await expect(syncOnce(db, { fetchImpl: server.fetchImpl, config: cfg })).rejects.toThrow("journal gap")
  expect(outboxCounts()).toEqual({ journal: 1, state: 1 })
  expect(syncStatus(db).last_error).toContain("journal gap")
})

test("bearer auth maps hashes to one machine and rejects bad tokens and bad batches", async () => {
  const token = "machine-token-1"
  const hash = await sha256Hex(token)
  expect(parseSyncTokens(JSON.stringify({ [hash]: "m1" }))).toEqual({ [hash]: "m1" })
  expect(parseSyncTokens("not json")).toEqual({})
  const req = new Request("https://sync.example/v1/ledgers/default/ingest", { method: "POST", headers: { authorization: `Bearer ${token}` } })
  expect(await authorizeMachine(req, JSON.stringify({ [hash]: "m1" }))).toBe("m1")
  expect(await authorizeMachine(new Request("https://sync.example/", { headers: { authorization: "Bearer wrong" } }), JSON.stringify({ [hash]: "m1" }))).toBeNull()
  expect(await authorizeMachine(new Request("https://sync.example/"), JSON.stringify({ [hash]: "m1" }))).toBeNull()

  const readToken = "read-token-1"
  const readHash = await sha256Hex(readToken)
  expect([...parseReadTokens(JSON.stringify([readHash]))]).toEqual([readHash])
  expect(await authorizeRead(new Request("https://sync.example/", { headers: { authorization: `Bearer ${readToken}` } }), JSON.stringify([readHash]))).toBe(true)
  expect(await authorizeRead(new Request("https://sync.example/", { headers: { authorization: "Bearer wrong" } }), JSON.stringify([readHash]))).toBe(false)

  const good = {
    stream_id: "stream-1",
    journal: [
      {
        outbox_seq: 1,
        seq: 1,
        session_id: "s1",
        turn: null,
        time: 1,
        event: "prompt",
        rule_id: null,
        outcome: null,
        reason: null,
        prompt_text: null,
        args_hash: null,
        output_hash: null,
        data_json: null,
        prev_hash: "a".repeat(64),
        row_hash: "b".repeat(64),
      },
    ],
    state: [],
  }
  expect(validateBatch(good)).toBeNull()
  expect(validateBatch({ ...good, state: [{ outbox_seq: 2, table: "tokens", key: "t1", op: "upsert", row: {} }] })).toContain("not allowed")
  expect(validateBatch({ ...good, journal: [{ ...good.journal[0], row_hash: "bad" }] })).toContain("row_hash")
  expect(validateBatch({ ...good, state: [{ outbox_seq: 2, table: "sessions", key: "s1", op: "upsert", row: null }] })).toContain("row object")
  expect(db.query("select value from sync_state where key = 'stream_id'").get()).toBeNull()
})

test("history CLI parses filters, fetches with a read token, and formats rows", async () => {
  expect(parseHistoryArgs(["--limit", "5", "--machine", "m1", "--event", "prompt", "--before", "123", "--json"])).toEqual({
    limit: 5,
    machine_id: "m1",
    event: "prompt",
    before: 123,
    json: true,
  })
  expect(() => parseHistoryArgs(["--limit", "0"])).toThrow("--limit")
  expect(() => parseHistoryArgs(["--nope"])).toThrow("unknown argument")

  let seenUrl = ""
  let seenAuth: string | null = null
  const fakeFetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    seenUrl = String(input)
    seenAuth = new Headers(init?.headers).get("authorization")
    return new Response(
      JSON.stringify({
        ok: true,
        rows: [
          {
            machine_id: "m1",
            stream_id: "s1",
            local_seq: 2,
            session_id: "sess1",
            turn: null,
            time: 1000,
            event: "prompt",
            rule_id: null,
            outcome: null,
            reason: null,
            prompt_text: "hello\nworld",
            data_json: null,
            row_hash: "b".repeat(64),
          },
        ],
        next_before: 1000,
      }),
      { status: 200 },
    )
  }) as typeof fetch
  const res = await fetchHistory({ endpoint: "https://sync.example", ledger: "default" }, "read-token", { limit: 5, event: "prompt" }, fakeFetch)
  expect(seenUrl).toContain("/v1/ledgers/default/history?")
  expect(seenUrl).toContain("limit=5")
  expect(seenUrl).toContain("event=prompt")
  expect(seenAuth).toBe("Bearer read-token")
  expect(res.rows).toHaveLength(1)
  expect(formatHistory(res.rows)).toContain("m1  prompt  hello world")

  const tokenPath = join(dir, "read-token")
  writeFileSync(tokenPath, "file-token\n")
  const oldEnv = process.env.HARNESS_READ_TOKEN
  delete process.env.HARNESS_READ_TOKEN
  try {
    expect(loadReadToken(tokenPath)).toBe("file-token")
    process.env.HARNESS_READ_TOKEN = "env-token"
    expect(loadReadToken(tokenPath)).toBe("env-token")
  } finally {
    if (oldEnv === undefined) delete process.env.HARNESS_READ_TOKEN
    else process.env.HARNESS_READ_TOKEN = oldEnv
  }
  expect(() => loadReadToken(join(dir, "missing-token"))).toThrow("read token")
})

test("archiveGroups groups journal rows by stream into deterministic JSONL objects", () => {
  const base = {
    session_id: null,
    turn: null,
    rule_id: null,
    outcome: null,
    reason: null,
    prompt_text: null,
    args_hash: null,
    output_hash: null,
    data_json: null,
    prev_hash: "a".repeat(64),
    received_at: 1,
  }
  const row = (machine_id: string, stream_id: string, local_seq: number, row_hash: string, time: number) => ({
    ...base,
    machine_id,
    stream_id,
    local_seq,
    time,
    event: "prompt",
    row_hash,
  })
  const groups = archiveGroups([
    row("m1", "s1", 2, "b".repeat(64), 20),
    row("m1", "s1", 1, "a".repeat(64), 10),
    row("m2", "s2", 7, "c".repeat(64), 30),
  ])
  expect(groups.map((g) => ({ stream: g.stream_id, key: g.key, first: g.first_seq, last: g.last_seq, rows: g.rows.length }))).toEqual([
    { stream: "s1", key: "journal/s1/1-2.jsonl", first: 1, last: 2, rows: 2 },
    { stream: "s2", key: "journal/s2/7-7.jsonl", first: 7, last: 7, rows: 1 },
  ])
  expect(groups[0]!.jsonl.split("\n").filter(Boolean).map((l) => JSON.parse(l).local_seq)).toEqual([1, 2])
})
