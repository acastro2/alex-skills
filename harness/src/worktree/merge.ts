export type Gh = (args: string[], env?: Record<string, string>) => { code: number; stdout: string; stderr: string }

export const spawnGh: Gh = (args, env) => {
  const r = Bun.spawnSync(["gh", ...args], { stdout: "pipe", stderr: "pipe", env: env ? { ...process.env, ...env } : undefined })
  return { code: r.exitCode ?? 1, stdout: r.stdout.toString(), stderr: r.stderr.toString() }
}

// Alex has two GitHub identities. A personal repo (owner acastro2) must run as acastro2; on the work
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
