// stop event: stop-proof (a done claim needs shown output).
import { mode } from "../ledger/registry.ts"
import { turnOf, type Turn } from "../turn.ts"
import { allow, hit, q1, type Env, type Out } from "./util.ts"

export const SENDBACK_CAP = 5

interface Check {
  id: string
  message: string
  data?: Record<string, unknown>
}

const TRIVIAL = /^\s*(true|:|exit\s+0|echo(\s.*)?|printf(\s.*)?)\s*$/

const DONE_CLAIM = /\b(done|fixed|works|working|complete|implemented)\b/i

// D47: a "done" claim after a code edit needs a green bundle from this turn.
function proofCheck(env: Env, edited: string[], reply: string): Check | null {
  if (!edited.some((p) => !/\.md$/i.test(p))) return null
  if (!DONE_CLAIM.test(reply)) return null
  // A green bundle counts only if one of its checks really tests something: `true`, `:`, `echo …`, `exit 0` prove nothing.
  const green = env.db
    .query(
      `select b.verified_json as v from journal j left join bundles b on b.id = json_extract(j.data_json, '$.bundleId')
        where j.session_id = ? and j.event = 'bundle' and j.outcome = 'green'
          and j.seq > coalesce((select min(seq) from journal where session_id = ? and turn = ?), 0)`,
    )
    .all(env.ev.session, env.ev.session, env.turn)
    .some((r: any) => {
      if (!r.v) return true // a bundle row is always written with its journal row; tests may seed the journal alone
      const cmds: string[] = (JSON.parse(r.v).reruns ?? []).map((x: { command: string }) => x.command)
      return cmds.some((c) => !TRIVIAL.test(c))
    })
  return green ? null : { id: "stop-proof", message: "You said it is done, but this turn has no green proof bundle. Call the `verify` tool with the commands that prove it." }
}

// What a stop check sees. `data` is the journal data of this stop.
export interface StopCtx {
  env: Env
  turn: Turn
  reply: string
  worker: boolean
  ownWt: string[] // worktrees a worker owns (empty for a root session)
  data: Record<string, unknown>
}

export interface StopCheck {
  name: string
  rules: string[] // the rule ids this check can emit
  run(c: StopCtx): Check[] | Promise<Check[]>
}

const on = (env: Env, id: string) => mode(env.db, id) !== "off"

// A check with one rule: it runs (and may cost a git call) only while its rule is not off.
const single = (id: string, f: (c: StopCtx) => Check | null, when: (c: StopCtx) => boolean = () => true): StopCheck => ({
  name: id,
  rules: [id],
  run: (c) => {
    if (!on(c.env, id) || !when(c)) return []
    const r = f(c)
    return r ? [r] : []
  },
})

export const STOP_CHECKS: StopCheck[] = [
  single("stop-proof", (c) => proofCheck(c.env, c.turn.edited, c.reply), (c) => !c.worker || c.ownWt.length > 0),
]

export async function stopChecks(env: Env): Promise<Out> {
  const { db, ev, turn } = env
  const reply = ev.reply ?? ""
  const t = turnOf(db, ev.session, turn)
  const data: Record<string, unknown> = { reply: reply.slice(0, 4000) }
  const worker = !!ev.parentSession
  const ownWt = worker
    ? (db.query("select path from worktrees where session_id = ? and removed_at is null").all(ev.session) as { path: string }[]).map((w) => w.path)
    : []
  const ctx: StopCtx = { env, turn: t, reply, worker, ownWt, data }

  const fired: Check[] = []
  for (const c of STOP_CHECKS) fired.push(...(await c.run(ctx)))
  if (!fired.length) return allow({ data })

  // stopActive: the agent was already sent back once. Do not repeat a check that fired last time.
  let todo = fired
  if (ev.stopActive) {
    const last = q1<{ data_json: string | null }>(
      db,
      "select data_json from journal where session_id = ? and turn = ? and event = 'stop.sendback' order by seq desc limit 1",
      ev.session,
      turn,
    )
    const prev: string[] = last?.data_json ? (JSON.parse(last.data_json).checks ?? []) : []
    todo = fired.filter((c) => !prev.includes(c.id))
    if (!todo.length) return allow({ data: { ...data, repeated: fired.map((c) => c.id) }, reason: `already sent back for: ${fired.map((c) => c.id).join(", ")}` })
  }

  // OpenCode has no stop_hook_active: the journal says which rules already sent this agent back this turn.
  // A rule sends back once per turn; the repeat is journaled as advise and the stop goes through.
  const done = new Set<string>()
  for (const r of db
    .query("select rule_id, data_json from journal where session_id = ? and turn = ? and event = 'stop.sendback'")
    .all(ev.session, turn) as { rule_id: string | null; data_json: string | null }[]) {
    if (r.rule_id) done.add(r.rule_id)
    try {
      for (const id of JSON.parse(r.data_json ?? "{}").checks ?? []) done.add(id)
    } catch {}
  }
  const again = todo.filter((c) => done.has(c.id))
  if (again.length) {
    todo = todo.filter((c) => !done.has(c.id))
    data.sentBack = again.map((c) => c.id)
    if (!todo.length) {
      return allow({
        ruleId: again[0].id,
        outcome: "advise",
        reason: `already sent back this turn: ${again.map((c) => `${c.id}: ${c.message}`).join(" | ")}`,
        data: { ...data, advised: again.map((c) => c.id) },
      })
    }
  }

  const sent = (q1<{ c: number }>(db, "select count(*) as c from sendbacks where session_id = ? and turn = ?", ev.session, turn) ?? { c: 0 }).c
  const ids = todo.map((c) => c.id)
  if (sent >= SENDBACK_CAP) {
    return allow({ data: { ...data, capped: ids }, reason: `cap reached: ${ids.join(", ")}` })
  }

  // Enforce hits send back; advise hits are only logged.
  const enforced: Check[] = []
  const advised: Check[] = []
  for (const c of todo) {
    const h = hit(env, c.id, c.message)
    if (h?.decision.outcome === "deny") enforced.push(c)
    else if (h) advised.push(c)
  }
  const checksData = { ...data, checks: enforced.map((c) => c.id), ...Object.assign({}, ...enforced.map((c) => c.data ?? {})) }
  if (!enforced.length) {
    return allow({ ruleId: advised[0].id, outcome: "advise", reason: advised.map((c) => `${c.id}: ${c.message}`).join(" | "), data: { ...data, advised: advised.map((c) => c.id) } })
  }
  const message = enforced.map((c) => `[${c.id}] ${c.message}`).join("\n")
  return {
    decision: { outcome: "deny", message, ruleId: enforced[0].id },
    event: "stop.sendback",
    ruleId: enforced[0].id,
    outcome: "deny",
    reason: message,
    data: checksData,
  }
}
