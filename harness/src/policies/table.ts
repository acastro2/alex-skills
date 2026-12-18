// Where each rule runs, in one place. core.ts dispatches tool.before from GUARDS, stop.ts runs STOP_CHECKS,
// and ruleEvents() reads the registry, so a rule's event column cannot drift from the code unnoticed.
// Adding a tool.before rule: add its guard here and its row in registry.ts. A stop rule: add it to STOP_CHECKS
// (declared next to its checks in stop.ts, re-exported here) and registry.ts.
import { append } from "../ledger/journal.ts"
import { mode, RULES } from "../ledger/registry.ts"
import type { Kind } from "../turn.ts"
import { checkPrStack } from "../shell/prstack.ts"
import { guardContextCeiling } from "./contextceiling.ts"
import { guardEgress } from "./egress.ts"
import { guardExecute, guardPath, guardShell } from "./guard.ts"
import { guardMcp } from "./mcp.ts"
import { guardNewSurface } from "./newsurface.ts"
import { guardPagePort } from "./pageport.ts"
import { guardPoll } from "./poll.ts"
import { guardPrBody } from "./prbody.ts"
import { guardRoundCap } from "./roundcap.ts"
import { guardSpawn } from "./spawn.ts"
import { guardTurnBudget } from "./turnbudget.ts"
import { hit, type Env, type Out } from "./util.ts"
import { guardPush, recordWorker } from "./worker.ts"
import { guardWorkstreamCap } from "./workstreamcap.ts"
import { guardWorktree } from "./worktree.ts"

export { STOP_CHECKS } from "./stop.ts"
export type { StopCheck } from "./stop.ts"

export interface Guard {
  name: string
  kinds: Kind[]
  rules: string[] // the rule ids this guard can emit
  run(env: Env): Out | null
}

// tool.before of an allowed verifier spawn: record `verifier.spawned` for the parent session.
// Never throws: a ledger error must not block the spawn.
function recordVerifier(env: Env): void {
  const i = env.ev.input ?? {}
  if (i.agent !== "verifier" || (typeof i.sessionID === "string" && i.sessionID)) return
  try {
    append(env.db, {
      session_id: env.ev.session,
      turn: env.turn,
      time: env.ev.time,
      event: "verifier.spawned",
      data: { agent: "verifier", ...(typeof i.model === "string" ? { model: i.model } : {}) },
    })
  } catch {}
}

// A worker spawn is recorded unless the spawn is denied (the recording stays a side effect of the spawn guard).
function spawn(env: Env): Out | null {
  const o = guardSpawn(env)
  if (o?.decision.outcome !== "deny") {
    recordWorker(env)
    recordVerifier(env)
  }
  return o
}

function guardPrStack(env: Env): Out | null {
  if (mode(env.db, "pr-stack") === "off") return null
  const i = env.ev.input ?? {}
  const command = String(i.command ?? "")
  if (!command.includes("gh")) return null
  const msg = checkPrStack(command, String(i.cwd ?? env.ev.cwd))
  return msg ? hit(env, "pr-stack", msg) : null
}

// The order here is the order of evaluation within a kind. The first deny wins (chain() in core.ts).
export const GUARDS: Guard[] = [
  { name: "shell", kinds: ["shell"], rules: ["recursive-delete", "merge-in-shell", "github-delete", "destructive-git", "harness-self", "ledger-write", "harness-config-write", "local-iac", "long-wait", "opaque-exec"], run: guardShell },
  { name: "path", kinds: ["edit"], rules: ["ledger-write", "harness-config-write"], run: guardPath },
  { name: "new-surface", kinds: ["edit"], rules: ["new-surface"], run: guardNewSurface },
  { name: "spawn", kinds: ["subagent"], rules: ["spawn-model", "spawn-lane", "spawn-acceptance"], run: spawn },
  { name: "workstream-cap", kinds: ["subagent"], rules: ["workstream-cap"], run: guardWorkstreamCap },
  { name: "round-cap", kinds: ["subagent"], rules: ["round-cap"], run: guardRoundCap },
  { name: "mcp", kinds: ["harness"], rules: ["mcp-session"], run: guardMcp },
  { name: "page-port", kinds: ["shell", "browse", "fetch"], rules: ["page-port"], run: guardPagePort },
  { name: "push", kinds: ["shell"], rules: ["push-gate"], run: guardPush },
  { name: "pr-body", kinds: ["shell"], rules: ["pr-body"], run: guardPrBody },
  { name: "pr-stack", kinds: ["shell"], rules: ["pr-stack"], run: guardPrStack },
  { name: "worktree", kinds: ["shell", "edit"], rules: ["main-checkout-write"], run: guardWorktree },
  { name: "poll", kinds: ["shell"], rules: ["poll-loop"], run: guardPoll },
  { name: "egress", kinds: ["shell", "fetch", "mcp", "external-write"], rules: ["egress"], run: guardEgress },
  {
    name: "execute",
    kinds: ["other"],
    rules: ["recursive-delete", "merge-in-shell", "github-delete", "destructive-git", "harness-self", "ledger-write", "harness-config-write", "local-iac", "long-wait", "opaque-exec", "push-gate", "pr-body", "main-checkout-write", "page-port"],
    run: guardExecute,
  },
  {
    name: "turn-budget",
    kinds: ["shell", "edit", "read", "subagent", "question", "todo", "browse", "fetch", "harness", "external-write", "mcp", "other"],
    rules: ["turn-budget"],
    run: guardTurnBudget,
  },
  {
    name: "context-ceiling",
    kinds: ["shell", "edit", "read", "subagent", "question", "todo", "browse", "fetch", "harness", "external-write", "mcp", "other"],
    rules: ["context-ceiling"],
    run: guardContextCeiling,
  },
]

export const guardsFor = (kind: Kind): Guard[] => GUARDS.filter((g) => g.kinds.includes(kind))

// Every event a rule runs on: its registry event plus the ones it declares in `also`.
export function ruleEvents(id: string): Set<string> {
  const r = RULES.find((x) => x.id === id)
  if (!r) throw new Error(`unknown rule: ${id}`)
  return new Set([r.event, ...(r.also ?? [])])
}
