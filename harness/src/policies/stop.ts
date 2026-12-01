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

// stop-finish: a root session that hands the turn back without asking Alex anything gets asked, up to
// FINISH_NUDGES times a turn, whether it really did everything it could do unattended. A question to Alex,
// or a blocker only he can clear, ends the turn with no nudge.
export const FINISH_NUDGES = 3
const ALEX_ONLY = /\b(HARNESS-OK|MERGE-OK|log ?in|sign in|2FA|passkey|captcha|approv\w*|your (call|decision|tap)|waiting (on|for) you|needs you)\b|\?\s*$/i

function finishCheck(env: Env, reply: string): Check | null {
  if (ALEX_ONLY.test(reply.trim())) return null
  const asked = q1(env.db, "select 1 as x from journal where session_id = ? and turn = ? and event = 'question.asked' limit 1", env.ev.session, env.turn)
  if (asked) return null
  return {
    id: "stop-finish",
    message:
      "Before Alex reviews this: did you really finish everything you could do unattended? If anything is left that you can do yourself (run it, fix it, verify it, push it), do it now. If you are waiting on Alex for a merge, an admin merge, a PR approval, a workflow-run approval or a harness apply, call `ask_grant` and ask him with the question tool, passing its `questions` payload verbatim; never ask him to type a grant line. For anything else only he can do, put the exact step on its own line, copy-ready, no placeholders left in it. If you need nothing from him, end with what is left and why only Alex can do it.",
  }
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
  single("stop-finish", (c) => finishCheck(c.env, c.reply), (c) => !c.worker),
]

// A rule sends back once per turn, except these, which may repeat up to their count.
const REPEATS: Record<string, number> = { "stop-finish": FINISH_NUDGES }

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
    todo = fired.filter((c) => !prev.includes(c.id) || REPEATS[c.id])
    if (!todo.length) return allow({ data: { ...data, repeated: fired.map((c) => c.id) }, reason: `already sent back for: ${fired.map((c) => c.id).join(", ")}` })
  }

  // OpenCode has no stop_hook_active: the journal says which rules already sent this agent back this turn.
  // A rule sends back once per turn; the repeat is journaled as advise and the stop goes through.
  const count = new Map<string, number>()
  for (const r of db
    .query("select rule_id, data_json from journal where session_id = ? and turn = ? and event = 'stop.sendback'")
    .all(ev.session, turn) as { rule_id: string | null; data_json: string | null }[]) {
    const ids = new Set<string>(r.rule_id ? [r.rule_id] : [])
    try {
      for (const id of JSON.parse(r.data_json ?? "{}").checks ?? []) ids.add(id)
    } catch {}
    for (const id of ids) count.set(id, (count.get(id) ?? 0) + 1)
  }
  const done = new Set([...count].filter(([id, n]) => n >= (REPEATS[id] ?? 1)).map(([id]) => id))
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
