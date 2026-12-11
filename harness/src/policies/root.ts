// Shared root-session check used by prompt, spawn, mcp, and agentmsg policies.
import type { Database } from "bun:sqlite"
import type { HarnessEvent } from "../types.ts"
import { agentOf, type AgentFields } from "./staleworker.ts"
import { q1 } from "./util.ts"

export type RootSubject = Pick<HarnessEvent, "session" | "parentSession" | "toolName"> &
  Partial<Pick<HarnessEvent, "event">> &
  AgentFields

// Returns a short reason when the caller is not a root session, or null when it is.
export function nonRoot(db: Database, ev: RootSubject): string | null {
  if (ev.parentSession) return `child of ${ev.parentSession}`
  const agent = agentOf(ev as HarnessEvent)
  if (agent) return `subagent ${agent}`
  const session = ev.session ?? ""
  if (!session) return null
  const sess = q1<{ p: string | null }>(db, "select parent_session_id as p from sessions where id = ?", session)
  if (sess?.p) return `child of ${sess.p}`
  const worker = q1<{ p: string | null }>(
    db,
    "select parent_session_id as p from workers where worker_session_id = ? and coalesce(parent_session_id, '') != worker_session_id limit 1",
    session,
  )
  if (worker) return `worker session ${session}`
  // MCP handlers have no hook event, so Claude subagents (which share the parent's session_id) are detected
  // via the in-flight PreToolUse journal row tagged with data.agent_id.
  if (!ev.event && ev.toolName) {
    const before = q1<{ seq: number; agent: string | null }>(
      db,
      `select seq, json_extract(data_json, '$.agent_id') as agent from journal
       where session_id = ? and event = 'tool.before' and json_extract(data_json, '$.tool') = ?
       order by seq desc limit 1`,
      session,
      ev.toolName,
    )
    if (before?.agent) {
      const done = q1(
        db,
        `select 1 as x from journal
         where session_id = ? and event = 'tool.after' and seq > ?
           and json_extract(data_json, '$.tool') = ?
           and json_extract(data_json, '$.agent_id') = ?
         limit 1`,
        session,
        before.seq,
        ev.toolName,
        before.agent,
      )
      if (!done) return `subagent ${before.agent}`
    }
  }
  return null
}
