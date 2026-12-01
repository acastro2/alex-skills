// Harness-authored question-tool grant offers and token-gated GitHub approvals (PR review approve, Actions run deploy).
import type { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { consume, holds } from "../ledger/authority.ts"
import { getMeta } from "../ledger/db.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import { ulid } from "../ledger/ulid.ts"
import { REPO_RE, runGhForRepo, spawnGh, type Gh } from "./merge.ts"

export type GrantAction = "merge" | "merge-admin" | "review" | "run" | "harness-apply"

export interface OfferOption {
  label: string
  description: string
}

export interface OfferQuestion {
  header: string
  question: string
  options: [OfferOption, OfferOption]
}

export type AskGrantResult =
  | { ok: true; offer_id: string; target: string; questions: [OfferQuestion] }
  | { ok: false; message: string }

interface PendingEnv {
  id: number
  name: string
}

function pendingDeployments(
  repo: string,
  runId: number,
  run: Gh,
): { ok: true; envs: PendingEnv[]; user: string | null } | { ok: false; reason: string; user: string | null; code: number } {
  const t = runGhForRepo(repo, ["api", `repos/${repo}/actions/runs/${runId}/pending_deployments`], run)
  if (t.r.code !== 0) {
    return { ok: false, reason: (t.r.stderr || t.r.stdout).trim() || `exit ${t.r.code}`, user: t.user, code: t.r.code }
  }
  let parsed: unknown
  try {
    parsed = JSON.parse(t.r.stdout || "[]")
  } catch {
    return { ok: false, reason: "invalid JSON from pending_deployments", user: t.user, code: 1 }
  }
  if (!Array.isArray(parsed)) {
    return { ok: false, reason: "pending_deployments did not return an array", user: t.user, code: 1 }
  }
  const envs: PendingEnv[] = []
  for (const item of parsed) {
    const env = (item as any)?.environment
    if (typeof env?.id === "number" && Number.isInteger(env.id) && typeof env?.name === "string" && env.name) {
      envs.push({ id: env.id, name: env.name })
    }
  }
  return { ok: true, envs, user: t.user }
}

function commitSubject(repoDir: string, sha: string): string {
  if (repoDir && existsSync(repoDir)) {
    const g = Bun.spawnSync(["git", "log", "-1", "--format=%s", sha], { cwd: repoDir, stdout: "pipe", stderr: "ignore" })
    if (g.exitCode === 0) {
      const s = g.stdout.toString().trim()
      if (s) return s
    }
  }
  return "(commit subject unavailable)"
}

// Build a harness-authored question payload and journal a `grant.offer` row.
// tool.after matches the question text and option labels byte for byte before issuing a token.
export function askGrant(
  db: Database,
  a: {
    session: string
    action: string
    repo?: string
    pr?: number
    run_id?: number
    request_id?: string
    now?: number
    cwd?: string
  },
  run: Gh = spawnGh,
): AskGrantResult {
  const actions: GrantAction[] = ["merge", "merge-admin", "review", "run", "harness-apply"]
  if (!actions.includes(a.action as GrantAction)) {
    return { ok: false, message: `bad action "${a.action}": expected one of ${actions.join(", ")}` }
  }
  const action = a.action as GrantAction

  let kind: "merge" | "harness" = "merge"
  let target = ""
  let pr: number | null = null
  let requestId: string | null = null
  let header = ""
  let question = ""
  let yesLabel = ""
  let yesDesc = ""
  let noDesc = "Do not proceed. No grant is recorded."

  if (action === "merge" || action === "merge-admin" || action === "review") {
    if (!a.repo || !REPO_RE.test(a.repo)) return { ok: false, message: `bad repo "${a.repo ?? ""}": use owner/name` }
    if (a.pr === undefined || !Number.isInteger(a.pr) || a.pr <= 0) return { ok: false, message: `bad PR number: ${a.pr}` }
    pr = a.pr
    target = `${action} ${a.repo}#${a.pr}`
    const how = "rebase if the repo allows it, else squash, else a merge commit"
    if (action === "merge") {
      header = "Merge PR"
      question = `Merge ${a.repo}#${a.pr}?`
      yesLabel = "Yes, merge"
      yesDesc = `One-time grant, valid 2 min, to merge ${a.repo}#${a.pr} (${how}).`
      noDesc = "Do not merge. No grant is recorded."
    } else if (action === "merge-admin") {
      header = "Admin merge"
      question = `Merge ${a.repo}#${a.pr} with ADMIN BYPASS of branch protection?`
      yesLabel = "Yes, admin merge"
      yesDesc = `One-time grant, valid 2 min, to merge ${a.repo}#${a.pr} with --admin (${how}).`
      noDesc = "Do not merge. No grant is recorded."
    } else {
      header = "Approve PR"
      question = `Submit an APPROVE review on ${a.repo}#${a.pr}?`
      yesLabel = "Yes, approve"
      yesDesc = `One-time grant, valid 2 min, to approve PR ${a.repo}#${a.pr}.`
      noDesc = "Do not approve. No grant is recorded."
    }
  } else if (action === "run") {
    if (!a.repo || !REPO_RE.test(a.repo)) return { ok: false, message: `bad repo "${a.repo ?? ""}": use owner/name` }
    if (a.run_id === undefined || !Number.isInteger(a.run_id) || a.run_id <= 0) {
      return { ok: false, message: `bad run_id: ${a.run_id}` }
    }
    const p = pendingDeployments(a.repo, a.run_id, run)
    if (!p.ok) return { ok: false, message: `could not read pending deployments for ${a.repo} run ${a.run_id}: ${p.reason}` }
    if (!p.envs.length) return { ok: false, message: `no pending deployments for run ${a.run_id} in ${a.repo}` }
    // Sanitize quotes so OpenCode's `"<q>"="<label>"` output format cannot become ambiguous.
    const envNames = p.envs.map((e) => e.name.replace(/"/g, "'")).join(", ")
    target = `run ${a.repo} ${a.run_id}`
    header = "Approve run"
    question = `Approve the waiting deployment of GitHub Actions run ${a.run_id} in ${a.repo} (environments: ${envNames})?`
    yesLabel = "Yes, approve"
    yesDesc = `One-time grant, valid 2 min, to approve pending deployments (${envNames}) on run ${a.run_id}.`
    noDesc = "Do not approve. No grant is recorded."
  } else {
    if (!a.request_id || typeof a.request_id !== "string") return { ok: false, message: "missing request_id" }
    const req = db
      .query("select id, sha, digest, state from requests where id = ?")
      .get(a.request_id) as { id: string; sha: string; digest: string; state: string } | null
    if (!req) return { ok: false, message: `unknown request: ${a.request_id}` }
    if (req.state !== "open") return { ok: false, message: `request is ${req.state}` }
    kind = "harness"
    requestId = req.id
    target = `harness-apply ${req.id}`
    const repoDir = getMeta(db, `request_repo:${req.id}`) ?? a.cwd ?? process.cwd()
    const rawSubject = commitSubject(repoDir, req.sha).replace(/\s+/g, " ").replace(/"/g, "'").slice(0, 120).trim()
    const subject = rawSubject.endsWith("?") ? rawSubject.slice(0, -1) : rawSubject
    const sha8 = req.sha.slice(0, 8)
    const digest8 = req.digest.slice(0, 8)
    header = "Apply patch"
    question = `Apply harness change ${sha8} (digest ${digest8}): ${subject}?`
    yesLabel = "Yes, apply"
    yesDesc = `One-time grant, valid 2 min, to apply harness change ${sha8} (digest ${digest8}).`
    noDesc = "Do not apply. No grant is recorded."
  }

  const options: [OfferOption, OfferOption] = [
    { label: yesLabel, description: yesDesc },
    { label: "No", description: noDesc },
  ]
  const now = a.now ?? Date.now()
  const offerId = ulid(now)
  upsertSession(db, { id: a.session, tool: "unknown" })
  append(db, {
    session_id: a.session,
    event: "grant.offer",
    outcome: "allow",
    data: {
      offer_id: offerId,
      action,
      kind,
      target,
      pr,
      request_id: requestId,
      header,
      question,
      options: options.map((o) => o.label),
      descriptions: options.map((o) => o.description),
      yes_label: yesLabel,
      session: a.session,
      time: now,
    },
    time: now,
  })
  return {
    ok: true,
    offer_id: offerId,
    target,
    questions: [{ header, question, options }],
  }
}

export function approvePr(
  db: Database,
  a: { session: string; repo: string; pr: number; body?: string },
  run: Gh = spawnGh,
): { ok: boolean; message: string } {
  if (!REPO_RE.test(a.repo)) return { ok: false, message: `bad repo "${a.repo}": use owner/name` }
  if (!Number.isInteger(a.pr) || a.pr <= 0) return { ok: false, message: `bad PR number: ${a.pr}` }

  const target = `review ${a.repo}#${a.pr}`
  upsertSession(db, { id: a.session, tool: "unknown" })
  const data = { repo: a.repo, pr: a.pr, target }
  const token = holds(db, { kind: "merge", session: a.session, pr: a.pr, target })
  if (!token || !consume(db, token)) {
    append(db, { session_id: a.session, event: "review.denied", outcome: "deny", data })
    return {
      ok: false,
      message: `PR review approval needs Alex's token for ${target}: call \`ask_grant\` (action "review") and pass its question to Alex via the question tool.`,
    }
  }

  const ghArgs = ["pr", "review", String(a.pr), "--repo", a.repo, "--approve", ...(a.body ? ["--body", a.body] : [])]
  const t = runGhForRepo(a.repo, ghArgs, run)
  const r = t.r
  const who = { ...data, account: t.user ?? "default" }
  if (r.code === 0) {
    append(db, { session_id: a.session, event: "review.done", outcome: "allow", data: { ...who, token_id: token } })
    return { ok: true, message: `Approved PR ${a.repo}#${a.pr}${t.user ? ` as ${t.user}` : ""}.` }
  }
  const reason = (r.stderr || r.stdout).trim()
  append(db, { session_id: a.session, event: "review.failed", outcome: "deny", reason, data: { ...who, token_id: token, code: r.code } })
  return {
    ok: false,
    message: `gh pr review failed (exit ${r.code})${t.user ? ` as ${t.user}` : ""}: ${reason}. The token is spent; request a new grant via \`ask_grant\`.`,
  }
}

export function approveRun(
  db: Database,
  a: { session: string; repo: string; run_id: number },
  run: Gh = spawnGh,
): { ok: boolean; message: string } {
  if (!REPO_RE.test(a.repo)) return { ok: false, message: `bad repo "${a.repo}": use owner/name` }
  if (!Number.isInteger(a.run_id) || a.run_id <= 0) return { ok: false, message: `bad run_id: ${a.run_id}` }

  const target = `run ${a.repo} ${a.run_id}`
  upsertSession(db, { id: a.session, tool: "unknown" })
  const data = { repo: a.repo, run_id: a.run_id, target }
  const token = holds(db, { kind: "merge", session: a.session, target })
  if (!token || !consume(db, token)) {
    append(db, { session_id: a.session, event: "run.denied", outcome: "deny", data })
    return {
      ok: false,
      message: `Workflow run approval needs Alex's token for ${target}: call \`ask_grant\` (action "run") and pass its question to Alex via the question tool.`,
    }
  }

  const p = pendingDeployments(a.repo, a.run_id, run)
  if (!p.ok) {
    const who = { ...data, account: p.user ?? "default" }
    append(db, { session_id: a.session, event: "run.failed", outcome: "deny", reason: p.reason, data: { ...who, token_id: token, code: p.code } })
    return {
      ok: false,
      message: `could not read pending deployments for ${a.repo} run ${a.run_id}: ${p.reason}. The token is spent; request a new grant via \`ask_grant\`.`,
    }
  }
  if (!p.envs.length) {
    const reason = `no pending deployments for run ${a.run_id} in ${a.repo}`
    append(db, { session_id: a.session, event: "run.failed", outcome: "deny", reason, data: { ...data, account: p.user ?? "default", token_id: token } })
    return { ok: false, message: `${reason}. The token is spent; request a new grant via \`ask_grant\`.` }
  }

  const postArgs = [
    "api",
    "-X",
    "POST",
    `repos/${a.repo}/actions/runs/${a.run_id}/pending_deployments`,
    ...p.envs.flatMap((e) => ["-F", `environment_ids[]=${e.id}`]),
    "-f",
    "state=approved",
    "-f",
    "comment=Approved by Alex via harness",
  ]
  const t = runGhForRepo(a.repo, postArgs, run)
  const r = t.r
  const envNames = p.envs.map((e) => e.name)
  const who = { ...data, account: t.user ?? "default", environments: envNames }
  if (r.code === 0) {
    append(db, { session_id: a.session, event: "run.done", outcome: "allow", data: { ...who, token_id: token } })
    return { ok: true, message: `Approved run ${a.run_id} in ${a.repo} (${envNames.join(", ")})${t.user ? ` as ${t.user}` : ""}.` }
  }
  const reason = (r.stderr || r.stdout).trim()
  append(db, { session_id: a.session, event: "run.failed", outcome: "deny", reason, data: { ...who, token_id: token, code: r.code } })
  return {
    ok: false,
    message: `gh api pending_deployments failed (exit ${r.code})${t.user ? ` as ${t.user}` : ""}: ${reason}. The token is spent; request a new grant via \`ask_grant\`.`,
  }
}
