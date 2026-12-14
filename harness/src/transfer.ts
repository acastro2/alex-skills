// Per-session transfer between independent Den VM ledgers.
// prepare freezes the source and returns a hash commitment plus portable workstream payload.
// stage freezes a pending destination. release exposes the local preimage as the receipt.
// activate checks the receipt against the commitment, restores the workstream, and unfreezes the target.
import type { Database } from "bun:sqlite"
import { createHash, randomBytes, timingSafeEqual } from "node:crypto"
import { resolve } from "node:path"
import { openLedger } from "./ledger/db.ts"
import { ulid } from "./ledger/ulid.ts"

interface PayloadStep {
  text: string
  state: string
}

interface Payload {
  title: string | null
  objective: string | null
  steps: PayloadStep[]
}

interface SourceRow {
  id: string
  source_session_id: string
  token: string
  commitment: string
  preimage: string
  payload_json: string
  worktree: string | null
  state: "prepared" | "released" | "cancelled"
}

interface StageRow {
  id: string
  target_session_id: string
  worktree: string
  commitment: string
  payload_json: string
  state: "staged" | "activated"
  workstream_id: string | null
}

export const MAX_TRANSFER_INPUT_BYTES = 256 * 1024

const commit = (id: string, preimage: string): string =>
  createHash("sha256").update(`den-transfer:v1\n${id}\n${preimage}`).digest("hex")

function same(a: string, b: string): boolean {
  const ab = Buffer.from(a)
  const bb = Buffer.from(b)
  return ab.length === bb.length && timingSafeEqual(ab, bb)
}

function parseObject(text: string, what: string): Record<string, any> {
  if (typeof text !== "string" || !text.trim()) throw new Error(`${what} is empty`)
  if (Buffer.byteLength(text, "utf8") > MAX_TRANSFER_INPUT_BYTES) throw new Error(`${what} is too large`)
  let v: unknown
  try {
    v = JSON.parse(text)
  } catch {
    throw new Error(`${what} is not valid JSON`)
  }
  if (!v || typeof v !== "object" || Array.isArray(v)) throw new Error(`${what} must be a JSON object`)
  return v as Record<string, any>
}

function normalizePayload(raw: unknown): Payload {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) throw new Error("prepare payload must be an object")
  const p = raw as Record<string, any>
  for (const k of Object.keys(p)) if (!["title", "objective", "steps"].includes(k)) throw new Error(`unexpected payload field: ${k}`)
  const title = p.title ?? null
  const objective = p.objective ?? null
  if (title !== null && typeof title !== "string") throw new Error("payload title must be a string or null")
  if (objective !== null && typeof objective !== "string") throw new Error("payload objective must be a string or null")
  if (!Array.isArray(p.steps)) throw new Error("payload steps must be an array")
  const steps = p.steps.map((s: any) => {
    if (!s || typeof s !== "object" || Array.isArray(s)) throw new Error("payload step must be an object")
    if (typeof s.text !== "string") throw new Error("payload step text must be a string")
    if (s.state !== undefined && s.state !== null && typeof s.state !== "string") throw new Error("payload step state must be a string")
    return { text: s.text, state: s.state || "todo" }
  })
  return { title, objective, steps }
}

function ensureSessionRow(db: Database, id: string): void {
  db.query("insert or ignore into sessions(id, tool, started_at) values(?, 'unknown', ?)").run(id, Date.now())
}

function requireSourceSession(db: Database, id: string): void {
  if (!db.query("select 1 as x from sessions where id = ?").get(id)) throw new Error(`unknown source session: ${id}`)
}

function freeze(db: Database, session: string, transferId: string, role: "source" | "destination"): void {
  ensureSessionRow(db, session)
  db.query(
    "insert into transfer_freezes(session_id, transfer_id, role, created_at) values(?, ?, ?, ?) on conflict(session_id) do nothing",
  ).run(session, transferId, role, Date.now())
}

// A destination is reserved only when it is a new import: no session row yet, or our own pending
// destination freeze for this same transfer. An existing session with any history or owner is never frozen.
function reserveDestination(db: Database, target: string, id: string): void {
  const sess = db.query("select 1 as x from sessions where id = ?").get(target)
  if (!sess) {
    freeze(db, target, id, "destination")
    return
  }
  const fr = db.query("select transfer_id, role from transfer_freezes where session_id = ?").get(target) as
    | { transfer_id: string; role: string }
    | null
  if (fr?.role === "destination" && fr.transfer_id === id) return
  if (fr) throw new Error("target session is frozen by another transfer")
  throw new Error("target session already exists; stage requires a fresh new-session")
}

function prepare(db: Database, source: string, id: string) {
  if (!source || !id) throw new Error("usage: harness transfer prepare <session> <transfer-id>")
  return db
    .transaction(() => {
      requireSourceSession(db, source)
      if (db.query("select 1 as x from transfers_source where id = ?").get(id)) throw new Error(`transfer already exists: ${id}`)
      if (db.query("select 1 as x from transfer_freezes where session_id = ?").get(source)) throw new Error(`session is already frozen: ${source}`)
      const child = db
        .query(
          `select w.id from workers w
           where w.parent_session_id = ? and w.finished_at is null
             and (w.worker_session_id is null or not exists (
               select 1 from sessions s where s.id = w.worker_session_id and s.ended_at is not null
             ))
           limit 1`,
        )
        .get(source) as { id: string } | null
      if (child) throw new Error("source session has an active worker; stop it before transfer")
      const selfWorker = db
        .query(
          `select w.id from workers w
           where w.worker_session_id = ? and coalesce(w.parent_session_id, '') != w.worker_session_id
             and w.finished_at is null
             and not exists (select 1 from sessions s where s.id = ? and s.ended_at is not null)
           limit 1`,
        )
        .get(source, source) as { id: string } | null
      if (selfWorker) throw new Error("an active worker session cannot transfer")

      const ws = db
        .query(
          "select id, title, objective from workstreams where owner_session_id = ? and coalesce(state, '') != 'done' order by updated_at desc, id desc limit 1",
        )
        .get(source) as { id: string; title: string | null; objective: string | null } | null
      const steps = ws
        ? (db
            .query("select text, state from workstream_steps where workstream_id = ? order by position, id")
            .all(ws.id) as { text: string | null; state: string | null }[])
        : []
      const payload: Payload = {
        title: ws?.title ?? null,
        objective: ws?.objective ?? null,
        steps: steps.map((s) => ({ text: s.text ?? "", state: s.state || "todo" })),
      }
      const ownedWts = db
        .query(
          "select path, workstream_id from worktrees where session_id = ? and state = 'active' and removed_at is null order by created_at desc, id desc",
        )
        .all(source) as { path: string | null; workstream_id: string | null }[]
      if (ownedWts.length > 1) throw new Error("source session owns multiple active worktrees; resolve them before transfer")
      const candidate = ownedWts[0] ?? null
      const related =
        candidate &&
        (ws ? candidate.workstream_id === null || candidate.workstream_id === ws.id : candidate.workstream_id === null)
      const worktree = candidate && related && candidate.path ? resolve(candidate.path) : null

      const preimage = randomBytes(32).toString("hex")
      const commitment = commit(id, preimage)
      const now = Date.now()
      db.query(
        `insert into transfers_source(id, source_session_id, token, commitment, preimage, payload_json, worktree, state, created_at)
         values(?, ?, ?, ?, ?, ?, ?, 'prepared', ?)`,
      ).run(id, source, commitment, commitment, preimage, JSON.stringify(payload), worktree, now)
      freeze(db, source, id, "source")
      return { version: 1, transferId: id, token: commitment, commitment, payload, worktree }
    })
    .immediate()
}

function stage(db: Database, target: string, id: string, worktreeArg: string, input: string) {
  if (!target || !id || !worktreeArg) throw new Error("usage: harness transfer stage <new-session> <transfer-id> <worktree>")
  const existing = db
    .query("select target_session_id, state from transfers_stage where id = ?")
    .get(id) as { target_session_id: string; state: string } | null
  if (existing) {
    if (existing.target_session_id !== target) reserveDestination(db, target, id)
    throw new Error(`transfer already staged: ${id}`)
  }
  if (db.query("select 1 as x from transfers_stage where target_session_id = ?").get(target)) {
    throw new Error("target session already has a staged transfer")
  }
  // Reserve a fresh destination or keep our own pending destination frozen before validating the request.
  reserveDestination(db, target, id)

  const p = parseObject(input, "prepare JSON on stdin")
  if (p.version !== undefined && p.version !== 1) throw new Error("unsupported prepare version")
  if (p.transferId !== id) throw new Error("prepare transfer id does not match")
  if (typeof p.token !== "string" || !p.token) throw new Error("prepare token is missing")
  if (typeof p.commitment !== "string" || !p.commitment) throw new Error("prepare commitment is missing")
  if (!same(p.token, p.commitment)) throw new Error("prepare token does not match commitment")
  if (p.worktree !== undefined && p.worktree !== null && typeof p.worktree !== "string") throw new Error("prepare worktree must be a string or null")
  const payload = normalizePayload(p.payload)

  const wtAbs = resolve(worktreeArg)
  const owned = db.query("select session_id from worktrees where path = ?").get(wtAbs) as { session_id: string | null } | null
  if (owned && owned.session_id && owned.session_id !== target) throw new Error("worktree belongs to another session")

  const now = Date.now()
  db.transaction(() => {
    db.query(
      `insert into transfers_stage(id, target_session_id, worktree, commitment, payload_json, state, created_at)
       values(?, ?, ?, ?, ?, 'staged', ?)`,
    ).run(id, target, wtAbs, p.commitment, JSON.stringify(payload), now)
  }).immediate()
  return { transferId: id, target, worktree: wtAbs, staged: true }
}

function release(db: Database, source: string, id: string) {
  if (!source || !id) throw new Error("usage: harness transfer release <session> <transfer-id>")
  return db
    .transaction(() => {
      requireSourceSession(db, source)
      const row = db.query("select * from transfers_source where id = ? and source_session_id = ?").get(id, source) as SourceRow | null
      if (!row) throw new Error(`transfer not found for source: ${id}`)
      if (row.state === "cancelled") throw new Error("transfer was cancelled before release")
      if (row.state === "prepared") {
        const now = Date.now()
        const changed = db
          .query("update transfers_source set state = 'released', released_at = ? where id = ? and state = 'prepared'")
          .run(now, id).changes
        if (changed !== 1) throw new Error("transfer release state changed")
        // The source stays frozen after release; only activate on the destination moves ownership.
        freeze(db, source, id, "source")
      }
      return { v: 1, transferId: id, preimage: row.preimage, commitment: row.commitment }
    })
    .immediate()
}

function cancel(db: Database, source: string, id: string) {
  if (!source || !id) throw new Error("usage: harness transfer cancel <session> <transfer-id>")
  return db
    .transaction(() => {
      requireSourceSession(db, source)
      const row = db.query("select * from transfers_source where id = ? and source_session_id = ?").get(id, source) as SourceRow | null
      if (!row) throw new Error(`transfer not found for source: ${id}`)
      if (row.state === "released") throw new Error("transfer already released; source cannot reopen")
      if (row.state === "cancelled") return { transferId: id, cancelled: true }
      db.query("update transfers_source set state = 'cancelled', cancelled_at = ? where id = ? and state = 'prepared'").run(Date.now(), id)
      db.query("delete from transfer_freezes where session_id = ? and transfer_id = ? and role = 'source'").run(source, id)
      return { transferId: id, cancelled: true }
    })
    .immediate()
}

function activate(db: Database, target: string, id: string, input: string) {
  if (!target || !id) throw new Error("usage: harness transfer activate <new-session> <transfer-id>")
  const row = db.query("select * from transfers_stage where id = ?").get(id) as StageRow | null
  if (!row) throw new Error(`transfer not staged on this ledger: ${id}`)
  if (row.target_session_id !== target) throw new Error("transfer is staged for another session")
  const receipt = parseObject(input, "release receipt JSON on stdin")
  if (receipt.v !== undefined && receipt.v !== 1) throw new Error("unsupported receipt version")
  if (receipt.transferId !== id) throw new Error("receipt transfer id does not match")
  if (typeof receipt.preimage !== "string" || !receipt.preimage) throw new Error("receipt preimage is missing")
  if (typeof receipt.commitment !== "string" || !receipt.commitment) throw new Error("receipt commitment is missing")
  if (!same(receipt.commitment, row.commitment)) throw new Error("receipt commitment does not match")
  if (!same(commit(id, receipt.preimage), row.commitment)) throw new Error("receipt preimage does not match commitment")
  if (row.state === "activated") {
    return { activated: true, transferId: id, workstreamId: row.workstream_id, worktree: row.worktree }
  }
  const payload = normalizePayload(JSON.parse(row.payload_json))
  ensureSessionRow(db, target)
  return db
    .transaction(() => {
      const fr = db.query("select transfer_id, role from transfer_freezes where session_id = ?").get(target) as
        | { transfer_id: string; role: string }
        | null
      if (!fr || fr.role !== "destination" || fr.transfer_id !== id) {
        throw new Error("destination freeze is missing or does not match this transfer")
      }
      const now = Date.now()
      const wsId = ulid()
      const repo = (db.query("select repo from sessions where id = ?").get(target) as { repo: string | null } | null)?.repo ?? null
      db.query(
        "insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)",
      ).run(wsId, target, repo, payload.title, payload.objective, now)
      payload.steps.forEach((s, i) => {
        db.query("insert into workstream_steps(id, workstream_id, position, text, state) values(?, ?, ?, ?, ?)").run(
          ulid(),
          wsId,
          i + 1,
          s.text,
          s.state,
        )
      })
      const existingWt = db.query("select id, session_id from worktrees where path = ?").get(row.worktree) as {
        id: string
        session_id: string | null
      } | null
      if (existingWt) {
        if (existingWt.session_id && existingWt.session_id !== target) throw new Error("worktree belongs to another session")
        db.query(
          "update worktrees set workstream_id = ?, session_id = ?, state = 'active', removed_at = null, repo = coalesce(repo, ?) where id = ?",
        ).run(wsId, target, repo, existingWt.id)
      } else {
        db.query(
          "insert into worktrees(id, workstream_id, session_id, repo, path, branch, state, sync_state, created_at) values(?, ?, ?, ?, ?, null, 'active', null, ?)",
        ).run(ulid(), wsId, target, repo, row.worktree, now)
      }
      const changed = db
        .query("update transfers_stage set state = 'activated', activated_at = ?, workstream_id = ? where id = ? and target_session_id = ? and state = 'staged'")
        .run(now, wsId, id, target).changes
      if (changed !== 1) throw new Error("transfer activation state changed")
      db.query("delete from transfer_freezes where session_id = ? and transfer_id = ? and role = 'destination'").run(target, id)
      return { activated: true, transferId: id, workstreamId: wsId, worktree: row.worktree }
    })
    .immediate()
}

function checkArg(a: string, max = 512): void {
  if (typeof a !== "string" || !a || a.length > max || a.includes("\0") || /[\r\n]/.test(a)) throw new Error("invalid transfer argument")
}

function requireArgs(rest: string[], count: number, usage: string): void {
  if (rest.length !== count) throw new Error(`usage: ${usage}`)
  const limits = [512, 512, 4096, 4096]
  for (let i = 0; i < count; i++) checkArg(rest[i]!, limits[i])
}

const USAGE =
  "harness transfer prepare <session> <id> | stage <new-session> <id> <worktree> | release <session> <id> | activate <new-session> <id> | cancel <session> <id>"

export function runTransfer(args: string[], input: string): unknown {
  if (!Array.isArray(args)) throw new Error(`usage: ${USAGE}`)
  const [verb, ...rest] = args
  if (typeof input !== "string") throw new Error("transfer input must be text")
  const db = openLedger()
  try {
    switch (verb) {
      case "prepare":
        requireArgs(rest, 2, "harness transfer prepare <session> <id>")
        return prepare(db, rest[0]!, rest[1]!)
      case "stage":
        requireArgs(rest, 3, "harness transfer stage <new-session> <id> <worktree>")
        return stage(db, rest[0]!, rest[1]!, rest[2]!, input)
      case "release":
        requireArgs(rest, 2, "harness transfer release <session> <id>")
        return release(db, rest[0]!, rest[1]!)
      case "activate":
        requireArgs(rest, 2, "harness transfer activate <new-session> <id>")
        return activate(db, rest[0]!, rest[1]!, input)
      case "cancel":
        requireArgs(rest, 2, "harness transfer cancel <session> <id>")
        return cancel(db, rest[0]!, rest[1]!)
      default:
        throw new Error(`usage: ${USAGE}`)
    }
  } finally {
    db.close()
  }
}
