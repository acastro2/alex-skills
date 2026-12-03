// Focus nudge: every 15th tool.after of a subagent (OpenCode child session or Claude agent_id)
// appends a one-line stay-on-task reminder quoting its contract OBJECTIVE:, and journals a focus.nudge row.
// Root sessions get a mid-turn nudge every 40th tool.after within the current turn, quoting the workstream objective.
import type { Database } from "bun:sqlite"
import { isOff } from "../ledger/authority.ts"
import { append, scrub } from "../ledger/journal.ts"
import type { HarnessEvent } from "../types.ts"
import type { Injection } from "./inject.ts"
import { NO_OBJECTIVE_LINE, objectiveLine } from "./objective.ts"
import { agentOf } from "./staleworker.ts"
import { q1, type Env } from "./util.ts"

export const FOCUS_EVERY = 15
export const ROOT_FOCUS_EVERY = 40
const MAX_OBJECTIVE = 160
const OBJ_PREFIX = "Workstream objective: "
const TAIL = "Stop overdoing it: do only what it needs, and do it well, the smallest change that holds. Then run your ACCEPTANCE commands, report, and stop."

export function extractObjective(text: string): string | null {
  for (const line of text.split(/\r?\n/)) {
    const m = /^\s*OBJECTIVE:\s*(.+)$/.exec(line)
    if (!m) continue
    const clean = scrub(m[1]!.trim().replace(/\s+/g, " ")).slice(0, MAX_OBJECTIVE).trim()
    if (clean) return clean
  }
  return null
}

function promptFromArg(arg: unknown): string | null {
  if (typeof arg !== "string" || !arg) return null
  try {
    const parsed = JSON.parse(arg)
    if (typeof parsed?.prompt === "string") return parsed.prompt
  } catch {
    // toolData() cuts non-shell args at 160 chars, so long spawn inputs arrive as truncated JSON.
    const m = /"prompt"\s*:\s*"((?:[^"\\]|\\.)*)/.exec(arg)
    if (m?.[1]) return m[1].replace(/\\r\\n|\\n|\\r/g, "\n").replace(/\\"/g, '"').replace(/\\\\/g, "\\")
  }
  return null
}

function objectiveFromData(raw: string | null | undefined): string | null {
  if (!raw) return null
  try {
    const d = JSON.parse(raw) as { arg?: unknown; goal?: unknown }
    const p = promptFromArg(d.arg)
    if (p) {
      const obj = extractObjective(p)
      if (obj) return obj
    }
    if (typeof d.goal === "string") return extractObjective(d.goal)
  } catch {}
  return null
}

function objectiveOf(db: Database, ev: HarnessEvent, parent: string, agent: string | undefined): string | null {
  const workerKey = agent ?? ev.session
  // OpenCode records the worker's full spawn prompt as its first prompt row.
  const firstPrompt = q1<{ t: string | null }>(
    db,
    "select prompt_text as t from journal where session_id = ? and event = 'prompt' and prompt_text is not null order by seq limit 1",
    workerKey,
  )
  if (firstPrompt?.t) {
    const obj = extractObjective(firstPrompt.t)
    if (obj) return obj
  }
  // Background spawns on both hosts tag the parent's subagent tool.after with workerSession.
  const spawnAfter = q1<{ d: string | null }>(
    db,
    "select data_json as d from journal where session_id = ? and event = 'tool.after' and json_extract(data_json, '$.workerSession') = ? order by seq desc limit 1",
    parent,
    workerKey,
  )
  const fromAfter = objectiveFromData(spawnAfter?.d)
  if (fromAfter) return fromAfter
  // Foreground Claude subagent: parent's tool.after has not fired yet, so use the single in-flight subagent tool.before.
  if (agent) {
    const lastAfter =
      q1<{ s: number | null }>(
        db,
        "select max(seq) as s from journal where session_id = ? and event = 'tool.after' and json_extract(data_json, '$.tool') = 'subagent'",
        parent,
      )?.s ?? 0
    const inflight = db
      .query(
        "select data_json as d from journal where session_id = ? and event = 'tool.before' and seq > ? and json_extract(data_json, '$.tool') = 'subagent' limit 2",
      )
      .all(parent, lastAfter) as { d: string | null }[]
    if (inflight.length === 1) return objectiveFromData(inflight[0]?.d)
  }
  return null
}

function rootObjective(db: Database, session: string): string | null {
  const line = objectiveLine(db, session)
  if (!line || line === NO_OBJECTIVE_LINE || !line.startsWith(OBJ_PREFIX)) return null
  const clean = scrub(line.slice(OBJ_PREFIX.length).trim().replace(/\s+/g, " ")).slice(0, MAX_OBJECTIVE).trim()
  return clean || null
}

export function rootFocusText(count: number, objective: string | null): string {
  return objective
    ? `harness: ${count} tools this turn on: "${objective}". Stop overdoing it: do only what the objective needs, and do it well. If it is met, verify, report, and stop. If you are stuck, say what blocks you.`
    : `harness: ${count} tools this turn. Stop overdoing it: do only what Alex asked, and do it well. If it is done, verify, report, and stop. If you are stuck, say what blocks you.`
}

export function focusText(objective: string | null): string {
  return objective ? `harness: stay on your objective: "${objective}". ${TAIL}` : `harness: stay on your task. ${TAIL}`
}

export function focusInjections(env: Env): Injection[] {
  const { db, ev } = env
  if (ev.event !== "tool.after" || !ev.session || isOff(db)) return []
  const agent = agentOf(ev)
  const parent = agent
    ? ev.session
    : ev.parentSession || q1<{ p: string | null }>(db, "select parent_session_id as p from sessions where id = ?", ev.session)?.p || null
  if (!parent && !agent) {
    const prior =
      q1<{ n: number }>(
        db,
        "select count(*) as n from journal where session_id = ? and turn = ? and event = 'tool.after' and (json_extract(data_json, '$.agent_id') is null or json_extract(data_json, '$.workerSession') is not null)",
        ev.session,
        env.turn,
      )?.n ?? 0
    const count = prior + 1
    if (count <= 0 || count % ROOT_FOCUS_EVERY !== 0) return []
    const already = q1(
      db,
      "select 1 as x from journal where session_id = ? and turn = ? and event = 'focus.nudge' and json_extract(data_json, '$.root') = 1 and json_extract(data_json, '$.count') = ? limit 1",
      ev.session,
      env.turn,
      count,
    )
    if (already) return []
    const text = rootFocusText(count, rootObjective(db, ev.session))
    append(db, {
      session_id: ev.session,
      turn: env.turn,
      time: ev.time,
      event: "focus.nudge",
      outcome: "inject",
      reason: text,
      data: { count, root: true, turn: env.turn },
    })
    return [{ ruleId: null as unknown as string, text, advise: false }]
  }
  if (!parent) return []

  const prior = agent
    ? (q1<{ n: number }>(
        db,
        "select count(*) as n from journal where session_id = ? and event = 'tool.after' and json_extract(data_json, '$.agent_id') = ? and json_extract(data_json, '$.workerSession') is null",
        ev.session,
        agent,
      )?.n ?? 0)
    : (q1<{ n: number }>(
        db,
        "select count(*) as n from journal where session_id = ? and event = 'tool.after'",
        ev.session,
      )?.n ?? 0)
  const count = prior + 1
  if (count <= 0 || count % FOCUS_EVERY !== 0) return []

  const already = agent
    ? q1(
        db,
        "select 1 as x from journal where session_id = ? and event = 'focus.nudge' and json_extract(data_json, '$.agent_id') = ? and json_extract(data_json, '$.count') = ? limit 1",
        ev.session,
        agent,
        count,
      )
    : q1(
        db,
        "select 1 as x from journal where session_id = ? and event = 'focus.nudge' and json_extract(data_json, '$.count') = ? limit 1",
        ev.session,
        count,
      )
  if (already) return []

  const text = focusText(objectiveOf(db, ev, parent, agent))
  append(db, {
    session_id: ev.session,
    turn: env.turn,
    time: ev.time,
    event: "focus.nudge",
    outcome: "inject",
    reason: text,
    data: agent ? { count, agent_id: agent } : { count, worker_session: ev.session },
  })
  return [{ ruleId: null as unknown as string, text, advise: false }]
}
