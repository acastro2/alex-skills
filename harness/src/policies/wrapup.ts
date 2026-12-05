// Session wrap-up: root sessions declare real work done once, closing open workstreams,
// journaling one `session.wrapup` row, and silencing nudges for the rest of the current turn.
import type { Database } from "bun:sqlite"
import { judge } from "../judgment.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import type { Turn } from "../turn.ts"
import { closeSessionWorkstreams } from "../worktree/lifecycle.ts"
import { procInfo } from "./processes.ts"
import { q1, shortArg } from "./util.ts"

export const SUMMARY_MAX = 300
// The first line of every wrap-up reply, so Alex sees at a glance the agent is done (his pick, 2026-12-03).
export const WRAPUP_MARKER = "🏁 WRAPPED UP:"
export const LIVE_WORK_MS = 30 * 60_000

const ULID_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ"
const ULID_TIME_PREFIX = /^[0-9A-HJKMNP-TV-Z]{10}/
const REAL_WORK_SHELL = /\bgit\s+(?:-C\s+\S+\s+)?push\b|\bgh\s+pr\s+(?:create|merge)\b|harness_apply|\btofu\s+apply\b/
const REAL_WORK_TOOL = /^(?:mcp:harness:)?(?:harness_apply|approve_command|verify)$/
const OUTCOME_TIMEOUT_MS = 3000
const OUTCOME_REFUSE_AT = 0.2
const OUTCOME_Q =
  "Does this proof show the outcome the user asked for, live in production and observed there (the deployed service, the applied change, the merged and live config, checked with a real call, a log of the user's own request, or the user's confirmation)? Answer no if the work is only local, only in a branch or an open PR, only in dev, or the proof only reads code, config or resource state."
const OUTCOME_REFUSE_MSG =
  "Not done: wrap up means the change is live in production and you saw it work there. Finishing locally, in a PR, or in dev is not a wrap-up. Ship it to prod (merge, apply, deploy, roll), run the real check there (the user's own request, its log, or a live call), put that output in proof, then call wrap_up again."
const OUTCOME_FALLBACK_RE =
  /\b(?:exit(?:\s+code)?[\s:=]+\d+|rc=\d+|(?:HTTP(?:\/\d(?:\.\d)?)?\s+|status[\s:=]+)?(?:200|201|204|400|401|403|404|500|502|503)|returned|logs?\s+show|ran|passed|deny|allow|confirmed\s+by)\b/i

export interface ShippedItem {
  what: string
  link?: string
  no_link_reason?: string
}

export interface OpenItem {
  what: string
  owner: string
}

export interface LiveWorker {
  id: string
  session: string
}

export interface LiveProcess {
  pid: number
  command: string | null
  port: number | null
}

export type WrapUpResult = { ok: true; overview: string } | { ok: false; message: string }

function ulidTime(id: string): number {
  if (!ULID_TIME_PREFIX.test(id)) return 0
  return [...id.slice(0, 10)].reduce((t, c) => t * 32 + Math.max(0, ULID_ALPHABET.indexOf(c)), 0)
}

export function currentTurn(db: Database, session: string): number {
  return q1<{ t: number | null }>(db, "select max(turn) as t from journal where session_id = ?", session)?.t ?? 0
}

export function wrappedThisTurn(db: Database, session: string, turn?: number): boolean {
  if (!session) return false
  const t = turn ?? currentTurn(db, session)
  return !!q1(
    db,
    "select 1 as x from journal where session_id = ? and turn = ? and event = 'session.wrapup' limit 1",
    session,
    t,
  )
}

export function liveWorkers(db: Database, session: string, now: number): LiveWorker[] {
  return db
    .query(
      `select id, worker_session_id as session from workers
       where parent_session_id = ? and worker_session_id is not null
         and last_active_at > ? and coalesce(last_active_event, '') not in ('stop', 'session.end')
       order by id`,
    )
    .all(session, now - LIVE_WORK_MS) as LiveWorker[]
}

export function liveUnkeptProcesses(db: Database, session: string): LiveProcess[] {
  const procs = db
    .query("select pid, command, port from processes where session_id = ? and ended_at is null and coalesce(keep, 0) = 0 order by id")
    .all(session) as { pid: number | null; command: string | null; port: number | null }[]
  return procs.filter((p): p is LiveProcess => p.pid != null && procInfo(p.pid) !== null)
}

function liveKeptProcesses(db: Database, session: string): LiveProcess[] {
  const procs = db
    .query("select pid, command, port from processes where session_id = ? and ended_at is null and keep = 1 order by id")
    .all(session) as { pid: number | null; command: string | null; port: number | null }[]
  return procs.filter((p): p is LiveProcess => p.pid != null && procInfo(p.pid) !== null)
}

// True when the ledger sees live work owned by `session`: a non-stopped worker active within 30 min,
// or an unkept registered process whose pid is still alive. Grounds `wait_own` and blocks `wrap_up`.
export function ownLiveWork(db: Database, session: string, now: number): boolean {
  if (liveWorkers(db, session, now).length > 0) return true
  return liveUnkeptProcesses(db, session).length > 0
}

export function hasRealWorkThisTurn(db: Database, session: string, turn: number, t: Turn): boolean {
  if (t.shell.some((s) => !s.failed && REAL_WORK_SHELL.test(s.command))) return true
  if (t.calls.some((call) => !call.failed && REAL_WORK_TOOL.test(call.tool))) return true

  const bounds = q1<{ seq: number | null; time: number | null }>(
    db,
    "select min(seq) as seq, min(time) as time from journal where session_id = ? and turn = ?",
    session,
    turn,
  )
  const startSeq = bounds?.seq ?? 0
  const hasBundle = !!q1(
    db,
    "select 1 as x from journal where session_id = ? and event = 'bundle' and (turn = ? or (turn is null and seq > ?)) limit 1",
    session,
    turn,
    startSeq,
  )
  if (hasBundle) return true

  if (bounds?.time != null) {
    const workers = db.query("select id from workers where parent_session_id = ?").all(session) as { id: string }[]
    if (workers.some((w) => ulidTime(w.id) >= bounds.time!)) return true
  }
  return false
}

function nonRootReason(db: Database, session: string): string | null {
  const sess = q1<{ p: string | null }>(db, "select parent_session_id as p from sessions where id = ?", session)
  if (sess?.p) return `wrap_up is only for root sessions (${session} is a child of ${sess.p}).`
  const worker = q1<{ p: string | null }>(db, "select parent_session_id as p from workers where worker_session_id = ? limit 1", session)
  if (worker) return `wrap_up is only for root sessions (${session} is a worker session).`
  // Claude subagents share the parent's session_id; PreToolUse logs data.agent_id before the MCP call runs.
  const before = q1<{ seq: number; agent: string | null }>(
    db,
    `select seq, json_extract(data_json, '$.agent_id') as agent from journal
     where session_id = ? and event = 'tool.before' and json_extract(data_json, '$.tool') = 'mcp:harness:wrap_up'
     order by seq desc limit 1`,
    session,
  )
  if (before?.agent) {
    const done = q1(
      db,
      `select 1 as x from journal
       where session_id = ? and event = 'tool.after' and seq > ?
         and json_extract(data_json, '$.tool') = 'mcp:harness:wrap_up'
         and json_extract(data_json, '$.agent_id') = ?
       limit 1`,
      session,
      before.seq,
      before.agent,
    )
    if (!done) return `wrap_up is only for root sessions (called from subagent ${before.agent}).`
  }
  return null
}

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return !!v && typeof v === "object" && !Array.isArray(v)
}

function formatProc(p: LiveProcess): string {
  const cmd = shortArg(p.command ?? "unknown", 80)
  return `${cmd} (PID ${p.pid}${p.port != null ? `, port ${p.port}` : ""})`
}

function renderOverview(a: {
  summary: string
  shipped: ShippedItem[]
  proof: string
  open: OpenItem[]
  later: string[]
}): string {
  const lines: string[] = [`${WRAPUP_MARKER} ${a.summary}`, "", "### Shipped"]
  if (a.shipped.length === 0) {
    lines.push("- None")
  } else {
    for (const s of a.shipped) {
      if (s.link) {
        lines.push(/^https?:\/\//.test(s.link) ? `- [${s.what}](${s.link})` : `- ${s.what} (${s.link})`)
      } else {
        lines.push(`- ${s.what} (${s.no_link_reason})`)
      }
    }
  }
  lines.push("", "### Proof", a.proof)
  if (a.open.length > 0) {
    lines.push("", "### Open")
    for (const o of a.open) lines.push(`- ${o.what} (${o.owner})`)
  }
  if (a.later.length > 0) {
    lines.push("", "### Later")
    for (const l of a.later) lines.push(`- ${l}`)
  }
  return lines.join("\n")
}

export async function wrapUp(
  db: Database,
  session: string,
  raw: Record<string, unknown>,
  now: number = Date.now(),
): Promise<WrapUpResult> {
  const nonRoot = nonRootReason(db, session)
  if (nonRoot) return { ok: false, message: nonRoot }

  if (typeof raw.summary !== "string" || !raw.summary.trim()) {
    return { ok: false, message: "summary is required and must be a non-empty string." }
  }
  const summary = raw.summary.trim()
  if (summary.length > SUMMARY_MAX) {
    return { ok: false, message: `summary is ${summary.length} chars; the limit is ${SUMMARY_MAX}.` }
  }

  if (typeof raw.proof !== "string" || !raw.proof.trim()) {
    return { ok: false, message: "proof is required and must be a non-empty string." }
  }
  const proof = raw.proof.trim()

  const rawShipped = raw.shipped ?? []
  if (!Array.isArray(rawShipped)) return { ok: false, message: "shipped must be an array." }
  const shipped: ShippedItem[] = []
  for (const item of rawShipped) {
    if (!isPlainObject(item) || typeof item.what !== "string" || !item.what.trim()) {
      return { ok: false, message: "each shipped item must have a non-empty `what` string." }
    }
    if (item.link !== undefined && item.link !== null && typeof item.link !== "string") {
      return { ok: false, message: `shipped item "${item.what.trim()}" has a non-string link.` }
    }
    if (item.no_link_reason !== undefined && item.no_link_reason !== null && typeof item.no_link_reason !== "string") {
      return { ok: false, message: `shipped item "${item.what.trim()}" has a non-string no_link_reason.` }
    }
    const what = item.what.trim()
    const link = typeof item.link === "string" ? item.link.trim() : ""
    const noLinkReason = typeof item.no_link_reason === "string" ? item.no_link_reason.trim() : ""
    if (!link && !noLinkReason) {
      return { ok: false, message: `shipped item "${what}" needs a link or no_link_reason.` }
    }
    shipped.push({ what, ...(link ? { link } : {}), ...(noLinkReason ? { no_link_reason: noLinkReason } : {}) })
  }

  const rawOpen = raw.open ?? []
  if (!Array.isArray(rawOpen)) return { ok: false, message: "open must be an array." }
  const open: OpenItem[] = []
  for (const item of rawOpen) {
    if (!isPlainObject(item) || typeof item.what !== "string" || !item.what.trim() || typeof item.owner !== "string" || !item.owner.trim()) {
      return { ok: false, message: "each open item must have non-empty strings `what` and `owner`." }
    }
    open.push({ what: item.what.trim(), owner: item.owner.trim() })
  }

  const rawLater = raw.later ?? []
  if (!Array.isArray(rawLater) || rawLater.some((x) => typeof x !== "string" || !x.trim())) {
    return { ok: false, message: "later must be an array of non-empty strings." }
  }
  const later = rawLater.map((x) => (x as string).trim())

  const workers = liveWorkers(db, session, now)
  const procs = liveUnkeptProcesses(db, session)
  if (workers.length > 0 || procs.length > 0) {
    const parts: string[] = []
    if (workers.length > 0) parts.push(`live worker(s): ${workers.map((w) => w.session).join(", ")}`)
    if (procs.length > 0) parts.push(`live unkept process(es): ${procs.map(formatProc).join(", ")}`)
    return {
      ok: false,
      message: `Cannot wrap up while own work is still live: ${parts.join("; ")}. Finish or stop them, or mark processes kept with keep_process first.`,
    }
  }

  const outcome = (
    await judge(
      {
        outcome: {
          q: OUTCOME_Q,
          fallback: () => (OUTCOME_FALLBACK_RE.test(proof) ? 0.9 : 0.5),
        },
      },
      JSON.stringify({ summary, shipped: shipped.map((s) => s.what), proof }),
      { timeoutMs: OUTCOME_TIMEOUT_MS, failFast: true },
    )
  ).outcome!

  const turn = currentTurn(db, session)
  if (outcome.source === "jev" && outcome.value <= OUTCOME_REFUSE_AT) {
    append(db, {
      session_id: session,
      turn,
      time: now,
      event: "wrapup.refused",
      outcome: "deny",
      reason: OUTCOME_REFUSE_MSG,
      data: { p: outcome.value, source: outcome.source },
    })
    return { ok: false, message: OUTCOME_REFUSE_MSG }
  }

  for (const p of liveKeptProcesses(db, session)) {
    const what = `kept process ${formatProc(p)}`
    if (!open.some((o) => o.what.includes(`PID ${p.pid}`))) {
      open.push({ what, owner: "Alex" })
    }
  }

  upsertSession(db, { id: session, tool: "unknown" })
  const workstreams_closed = closeSessionWorkstreams(db, session)
  append(db, {
    session_id: session,
    turn,
    time: now,
    event: "session.wrapup",
    outcome: "done",
    reason: summary,
    data: { turn, summary, shipped, proof, open, later, workstreams_closed, outcome_p: outcome.value },
  })

  return { ok: true, overview: renderOverview({ summary, shipped, proof, open, later }) }
}
