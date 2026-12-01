import type { Database } from "bun:sqlite"
import { consume, holds } from "../ledger/authority.ts"
import { append, upsertSession } from "../ledger/journal.ts"

export type Gh = (args: string[], env?: Record<string, string>) => { code: number; stdout: string; stderr: string }

export const spawnGh: Gh = (args, env) => {
  const r = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe", env: env ? { ...process.env, ...env } : undefined })
  return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
}

// Alex has two GitHub identities. A personal repo (owner acastro2) must merge as acastro2; on the work
// account the same call fails as an Enterprise Managed User (seen live 4 times on 2026-11-30).
export const accountFor = (repo: string): string | null => {
  const owner = repo.split("/")[0]?.toLowerCase() ?? ""
  return owner === "acastro2" ? "acastro2" : null
}

/** The env that makes `gh` speak as that user, or undefined for the default account. Never logs the token. */
export function accountEnv(user: string | null, run: Gh = spawnGh): Record<string, string> | undefined {
  if (!user) return undefined
  const r = run(["auth", "token", "--user", user])
  const token = r.stdout.trim()
  return r.code === 0 && token ? { GH_TOKEN: token } : undefined
}

export const REPO_RE = /^[\w.-]+\/[\w.-]+$/

const EMU = /Enterprise Managed User|could not resolve to a Repository|Unauthorized/i

// Run `gh` with the identity that owns the repo, not whichever account happens to be active.
export function runGhForRepo(
  repo: string,
  args: string[],
  run: Gh = spawnGh,
): { user: string | null; r: { code: number; stdout: string; stderr: string } } {
  const mapped = accountFor(repo)
  const attempt = (user: string | null) => {
    const env = accountEnv(user, run)
    return { user: env ? user : null, r: run(args, env) }
  }
  let t = attempt(mapped)
  // No token for the mapped user: fall back to the default account rather than fail blind.
  if (t.r.code !== 0 && mapped && t.user === null) t = attempt(null)
  // The default account hit an Enterprise Managed User wall: try the repo owner's identity once.
  if (t.r.code !== 0 && mapped && t.user !== mapped && EMU.test(t.r.stderr + t.r.stdout)) t = attempt(mapped)
  return t
}

// The merge method the repo allows: rebase first (D26), then squash, then a merge commit. Some repos refuse rebase
// (bt-canon allows merge commits only, seen live 2026-11-30). Unreadable settings keep rebase, so GitHub decides.
export type MergeMethod = "rebase" | "squash" | "merge"
export function mergeMethod(repo: string, run: Gh = spawnGh): MergeMethod {
  const t = runGhForRepo(repo, ["api", `repos/${repo}`, "--jq", "[.allow_rebase_merge, .allow_squash_merge, .allow_merge_commit]"], run)
  try {
    const [rebase, squash, merge] = JSON.parse(t.r.stdout)
    if (rebase === false && squash === true) return "squash"
    if (rebase === false && squash === false && merge === true) return "merge"
  } catch {}
  return "rebase"
}
/** Rule types that apply to a branch (e.g. "merge_queue"). Empty when unreadable. */
export function branchRules(repo: string, branch: string, run: Gh = spawnGh): string[] {
  const t = runGhForRepo(repo, ["api", `repos/${repo}/rules/branches/${encodeURIComponent(branch)}`, "--jq", "[.[].type]"], run)
  try {
    const v = JSON.parse(t.r.stdout)
    return Array.isArray(v) ? v.filter((x): x is string => typeof x === "string") : []
  } catch {
    return []
  }
}
export const methodWords = (m: MergeMethod) => (m === "rebase" ? "by rebase" : m === "squash" ? "by squash" : "with a merge commit")

export const NEEDS_TOKEN =
  "Merge needs Alex's Yes: call `ask_grant` (action \"merge\"), pass its `questions` payload verbatim to the question tool, then call merge_pr again. Do not ask him to type MERGE-OK."

// Rebase when the repo allows it (D26), else what the repo allows (mergeMethod). The token is single use and bound to
// this session, target and PR.
export function mergePr(
  db: Database,
  a: { session: string; repo: string; pr: number; admin?: boolean },
  run: Gh = spawnGh,
): { ok: boolean; message: string } {
  if (!REPO_RE.test(a.repo)) return { ok: false, message: `bad repo "${a.repo}": use owner/name` }
  if (!Number.isInteger(a.pr) || a.pr <= 0) return { ok: false, message: `bad PR number: ${a.pr}` }

  const admin = a.admin === true
  const target = `${admin ? "merge-admin" : "merge"} ${a.repo}#${a.pr}`
  upsertSession(db, { id: a.session, tool: "unknown" })
  const data = { repo: a.repo, pr: a.pr, target, ...(admin ? { admin: true } : {}) }
  const token = holds(db, { kind: "merge", session: a.session, pr: a.pr, target })
  if (!token || !consume(db, token)) {
    append(db, { session_id: a.session, event: "merge.denied", outcome: "deny", data })
    return {
      ok: false,
      message: admin
        ? `Admin merge needs Alex's token for ${target}: call \`ask_grant\` (action "merge-admin") and pass its question to Alex via the question tool.`
        : NEEDS_TOKEN,
    }
  }

  const view = () => {
    const v = runGhForRepo(a.repo, ["pr", "view", String(a.pr), "--repo", a.repo, "--json", "state,baseRefName,autoMergeRequest"], run)
    try {
      const j = JSON.parse(v.r.stdout)
      return { state: String(j.state ?? "UNKNOWN"), base: typeof j.baseRefName === "string" ? j.baseRefName : "", auto: j.autoMergeRequest != null }
    } catch {
      return { state: "UNKNOWN", base: "", auto: false }
    }
  }
  const before = view()
  if (before.state === "MERGED") {
    append(db, { session_id: a.session, event: "merge.noop", outcome: "allow", reason: "already merged", data: { ...data, token_id: token } })
    return { ok: true, message: `${a.repo}#${a.pr} was already merged. Nothing was done.` }
  }
  // A base branch that requires a merge queue refuses a direct merge, even with --admin ("Base branch was modified",
  // seen live 2026-12-01 on builder-hub #958). Enqueue instead: no method flag, GitHub's queue picks it.
  const queue = before.base !== "" && branchRules(a.repo, before.base, run).includes("merge_queue")
  const method = mergeMethod(a.repo, run)
  const ghArgs = queue
    ? ["pr", "merge", String(a.pr), "--repo", a.repo, "--auto"]
    : ["pr", "merge", String(a.pr), "--repo", a.repo, `--${method}`, ...(admin ? ["--admin"] : [])]
  const t = runGhForRepo(a.repo, ghArgs, run)
  const r = t.r
  const who = { ...data, account: t.user ?? "default", ...(queue ? { queue: true } : {}) }
  if (r.code === 0) {
    // Exit 0 is not proof: on a protected branch gh can exit 0 having only enabled auto-merge (seen live 2026-11-30,
    // builder-hub #953/#954). Report "Merged" only when GitHub says the PR is MERGED.
    const { state, auto } = view()
    if (queue && state !== "MERGED") {
      append(db, { session_id: a.session, event: "merge.queued", outcome: "allow", data: { ...who, token_id: token, state } })
      return {
        ok: true,
        message: `QUEUED, not merged yet: ${a.repo}#${a.pr} is in the ${before.base} merge queue; GitHub merges it when the queue's checks pass.${admin ? " Admin bypass does not apply to a merge queue." : ""} Do not report it as merged.`,
      }
    }
    if (state === "MERGED") {
      append(db, { session_id: a.session, event: "merge.done", outcome: "allow", data: { ...who, token_id: token } })
      return { ok: true, message: `Merged ${a.repo}#${a.pr} ${methodWords(method)}${admin ? " with --admin" : ""}${t.user ? ` as ${t.user}` : ""}.` }
    }
    const what = auto ? "only enabled auto-merge" : `left the PR ${state}`
    append(db, { session_id: a.session, event: "merge.pending", outcome: "deny", reason: what, data: { ...who, token_id: token, state, auto } })
    return {
      ok: false,
      message: `NOT merged: gh exited 0 but ${what} on ${a.repo}#${a.pr}${auto ? "; GitHub merges it when the branch rules pass (required reviews or checks)" : ""}. The token is spent. Do not report this as merged.`,
    }
  }
  const reason = (r.stderr || r.stdout).trim()
  append(db, { session_id: a.session, event: "merge.failed", outcome: "deny", reason, data: { ...who, token_id: token, code: r.code } })
  return {
    ok: false,
    message: `gh pr merge failed (exit ${r.code})${t.user ? ` as ${t.user}` : ""}: ${reason}. The token is spent; call \`ask_grant\` again and re-ask Alex with the question tool.`,
  }
}
