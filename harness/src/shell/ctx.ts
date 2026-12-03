// The real-world ShellCtx for a cwd: repo root, branch, allowlist roots and the git
// tracked-or-ignored test. Shared by guard-lite, the adapters' failure mode and the core.
import { homedir, tmpdir } from "node:os"
import type { ShellCtx } from "./rules"

function git(args: string[], cwd: string): { ok: boolean; out: string } {
  try {
    const r = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "ignore", timeout: 2000 })
    return { ok: r.exitCode === 0, out: (r.stdout?.toString() ?? "").trim() }
  } catch {
    return { ok: false, out: "" }
  }
}

const isDefaultName = (b: string) => b === "main" || b === "master" || b === "HEAD"

function mergedOnRemote(repoRoot: string, remote: string, branch: string): boolean {
  if (!remote || !branch || remote.startsWith("-") || branch.startsWith("-") || remote.includes("..") || branch.includes("..")) return false
  const clean = branch.startsWith("refs/heads/") ? branch.slice("refs/heads/".length) : branch
  if (!clean || clean.startsWith("-") || clean.startsWith("refs/") || isDefaultName(clean)) return false
  const prefix = `refs/remotes/${remote}/`
  const head = git(["symbolic-ref", "--quiet", `${prefix}HEAD`], repoRoot)
  let def: string | null = null
  if (head.ok && head.out.startsWith(prefix)) {
    def = head.out.slice(prefix.length)
  } else if (git(["show-ref", "--verify", "--quiet", `${prefix}main`], repoRoot).ok) {
    def = "main"
  } else if (git(["show-ref", "--verify", "--quiet", `${prefix}master`], repoRoot).ok) {
    def = "master"
  }
  if (!def || clean === def) return false
  const ref = `${prefix}${clean}`
  if (!git(["show-ref", "--verify", "--quiet", ref], repoRoot).ok) return false
  return git(["merge-base", "--is-ancestor", ref, `${prefix}${def}`], repoRoot).ok
}

export const DESTRUCTIVE = ["recursive-delete", "merge-in-shell", "destructive-git", "opaque-exec"] as const

export function shellCtx(cwd: string, only?: readonly string[]): ShellCtx {
  const home = process.env.HOME || homedir()
  const top = git(["rev-parse", "--show-toplevel"], cwd)
  const repoRoot = top.ok && top.out ? top.out : null
  const branch = git(["symbolic-ref", "--short", "-q", "HEAD"], cwd)
  const roots = [tmpdir(), "/tmp", `${home}/.agents/skill-workspace`]
  if (process.env.TMPDIR) roots.push(process.env.TMPDIR)
  return {
    cwd,
    home,
    repoRoot,
    allowRoots: roots,
    branch: branch.ok && branch.out ? branch.out : undefined,
    isTrackedOrIgnored: (p) =>
      !!repoRoot && (git(["ls-files", "--error-unmatch", "--", p], repoRoot).ok || git(["check-ignore", "-q", "--", p], repoRoot).ok),
    isMergedRemote: (remote, b) => !!repoRoot && mergedOnRemote(repoRoot, remote, b),
    only,
  }
}
