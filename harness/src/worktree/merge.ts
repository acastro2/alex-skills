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

export const NEEDS_TOKEN =
  "Merge needs Alex's token: call `ask_grant` and pass its question to Alex via the question tool, or he types `MERGE-OK <pr>` as the first line of a prompt (admin merges require `ask_grant`)."

// Always a rebase merge, never a merge commit (D26). The token is single use and bound to this session, target and PR.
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

  const ghArgs = ["pr", "merge", String(a.pr), "--repo", a.repo, "--rebase", ...(admin ? ["--admin"] : [])]
  const t = runGhForRepo(a.repo, ghArgs, run)
  const r = t.r
  const who = { ...data, account: t.user ?? "default" }
  if (r.code === 0) {
    append(db, { session_id: a.session, event: "merge.done", outcome: "allow", data: { ...who, token_id: token } })
    return { ok: true, message: `Merged ${a.repo}#${a.pr} by rebase${admin ? " with --admin" : ""}${t.user ? ` as ${t.user}` : ""}.` }
  }
  const reason = (r.stderr || r.stdout).trim()
  append(db, { session_id: a.session, event: "merge.failed", outcome: "deny", reason, data: { ...who, token_id: token, code: r.code } })
  return {
    ok: false,
    message: `gh pr merge failed (exit ${r.code})${t.user ? ` as ${t.user}` : ""}: ${reason}. The token is spent; request a new grant via \`ask_grant\`${admin ? "" : ` or have Alex type MERGE-OK ${a.pr}`} again.`,
  }
}
