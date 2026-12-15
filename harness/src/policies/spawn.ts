// tool.before on subagent calls: the spawn rules and the worker contract (D17, Phase 3 "Spawn").
import { mode } from "../ledger/registry.ts"
import { nonRoot } from "./root.ts"
import { hit, type Env, type Out } from "./util.ts"

export const CONTRACT_MARKER = "HARNESS-CONTRACT v1"

export const CONTRACT = [
  CONTRACT_MARKER,
  "- Load the `coding` skill first. Read the code first.",
  "- Do only the objective in this contract. Anything else you find goes under LATER: in your reply; do not do it.",
  "- Outside a git repo, acceptance commands must be read-only checks of the end state (systemctl is-active, curl -sf, test -f, grep -q). The harness runs them again, live.",
  "- Make the smallest change that holds: reuse existing code, the stdlib or the platform; one line if it reads at a glance.",
  "- Run tests freely. Never write or edit a test file by any tool (edit or shell) unless you are the `test-writer` agent; allowed tests come from `test-writer` or the parent.",
  "- No git writes (add, commit, checkout, branch, stash, reset) outside your own worktree.",
  "- If a test looks wrong, flag it. Do not edit it.",
  "- End your reply with MANUAL PROOF: (the command you ran and its real output; for UI, a screenshot), then SUMMARY: and KNOWN_GAPS: (what you skipped or did not check).",
].join("\n")

// A worker told to change nothing (a review, a read) has no acceptance commands to prove.
// The harness's own CONTRACT lines ("Do not edit it.") do not count: only the task's words decide.
const CONTRACT_LINES = new Set(CONTRACT.split("\n").map((l) => l.trim()))
export const isReadOnly = (prompt: string) => {
  const task = prompt
    .split(/\r?\n/)
    .filter((l) => !CONTRACT_LINES.has(l.trim()))
    .join("\n")
  return /\bread[- ]only\b|\bchange nothing\b|\bdo not (?:edit|change|write)\b|\bno (?:file )?(?:edits|writes|changes)\b/i.test(task)
}

// A worker may start workers only on the cheap lane (Alex 2026-12-04, Haiku #High added 2026-12-07): Haiku #High, Hydrogen, or the DeepSeek fallback at #high.
export const CHEAP_LANE = /^(?:cursor\/claude-haiku-5-5#High|cursor\/gemini-4-hydrogen(?:#.*)?|opencode-go\/deepseek-v4\.1-flash#high)$/
export const LANE_MSG =
  "A worker may start workers only on the cheap lane: `cursor/claude-haiku-5-5#High`, `cursor/gemini-4-hydrogen#High`, or `opencode-go/deepseek-v4.1-flash#high` when Cursor is down. Only for files in your own allowlist. Anything that needs a stronger model goes back to your parent under NEEDS PARENT."

const isWorker = (env: Env): boolean => nonRoot(env.db, env.ev) !== null

export const isGeneral = (agent: unknown) => agent === "general" || agent === "general-purpose"

export function guardSpawn(env: Env): Out | null {
  const i = env.ev.input ?? {}
  // A follow-up to a running worker (sessionID set) steers it; it is not a new spawn.
  if (typeof i.sessionID === "string" && i.sessionID) return null
  const prompt = String(i.prompt ?? "")
  const model = i.model

  if (typeof model !== "string" || !model.trim()) {
    const o = hit(env, "spawn-model", "Set `model`, see AGENTS.md Execution.")
    if (o) return o
  }
  if (typeof model === "string" && !CHEAP_LANE.test(model.trim()) && isWorker(env)) {
    const o = hit(env, "spawn-lane", LANE_MSG)
    if (o) return o
  }
  if (!isGeneral(i.agent)) return null

  if (isReadOnly(prompt)) return null
  if (!/^ACCEPTANCE:/m.test(prompt)) {
    const o = hit(env, "spawn-acceptance", "Add an ACCEPTANCE: block with the exact commands that prove the work.")
    if (o) return o
  }
  if (!/^\s*-?\s*AC-\d+:/m.test(prompt)) {
    const o = hit(
      env,
      "spawn-acceptance",
      "Add numbered criteria (AC-1: ..., AC-2: ...) naming the rules, edge cases and exclusions. The verifier blocks only on these.",
    )
    if (o) return o
  }
  if (mode(env.db, "spawn-acceptance") === "off" || prompt.includes(CONTRACT_MARKER)) return null

  if (env.ev.tool === "claude") {
    return {
      decision: { outcome: "modify", input: { ...i, prompt: `${prompt.trimEnd()}\n\n${CONTRACT}` }, ruleId: "spawn-acceptance" },
      ruleId: "spawn-acceptance",
      reason: "worker contract appended",
    }
  }
  // OpenCode cannot change the input (Phase 0), so the deny message carries the contract.
  return hit(env, "spawn-acceptance", `Keep \`OBJECTIVE: <one line>\` as the prompt's first line, add this worker contract at the end, then retry:\n${CONTRACT}`)
}
