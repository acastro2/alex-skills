// Workstream objective: the line the prompt hook injects, and the stop check that makes every reply open with it.
// Alex decided (2026-11-28): each reply opens with the objective and the current step, so he can switch context fast.
import type { Database } from "bun:sqlite"
import { q1, type Env } from "./util.ts"

export const NO_OBJECTIVE_LINE = "Workstream has no objective: set it with workstream_update (objective)."
export const OBJECTIVE_MESSAGE = "Open the reply with `**Objective:** <the objective>. **Now:** <current step>`."

// The session's latest open workstream: the same pick as workstream_update and the compact-state inject.
function latestOpen(db: Database, session: string): { objective: string | null } | null {
  return q1<{ objective: string | null }>(
    db,
    "select objective from workstreams where owner_session_id = ? and coalesce(state, '') != 'done' order by updated_at desc, id desc limit 1",
    session,
  )
}

// One line for the agent context, or null when the session has no open workstream.
export function objectiveLine(db: Database, session: string): string | null {
  const ws = latestOpen(db, session)
  if (!ws) return null
  return ws.objective ? `Workstream objective: ${ws.objective}` : NO_OBJECTIVE_LINE
}

const OBJECTIVE_HEAD = /^\*\*Objective:\*\* +\S/
const NOW = /\*\*Now:\*\* +\S/

// The reply must start with `**Objective:** <text>` and carry `**Now:** <text>` on that line or the next.
export const opensRight = (reply: string): boolean => {
  const [first = "", second = ""] = reply.trimStart().split(/\r?\n/, 2)
  return OBJECTIVE_HEAD.test(first) && (NOW.test(first) || NOW.test(second))
}

// Pure text check first; the ledger is read only for a reply that fails it.
// A worker reports to its parent, not to Alex. A turn that only asks with the question tool has no reply to open.
export function objectiveCheck(env: Env, reply: string, worker: boolean): { id: string; message: string } | null {
  if (opensRight(reply)) return null
  if (worker || !latestOpen(env.db, env.ev.session)) return null
  if (!reply.trim() && q1(env.db, "select 1 as x from journal where session_id = ? and turn = ? and event in ('question.asked', 'question.answered') limit 1", env.ev.session, env.turn)) return null
  return { id: "stop-objective", message: OBJECTIVE_MESSAGE }
}
