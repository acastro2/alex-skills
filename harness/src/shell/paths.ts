// Path rules for edit/write tools. rules.ts reuses the same predicates for shell writes.
import { posix as path } from "node:path"

export const LEDGER_MSG = "Only the harness writes its state."
// Protected config files outside the harness repo go through config_request + config_apply.
export const CONFIG_MSG =
  "This file is protected. Propose the change with config_request (a unified diff) and config_apply; Alex approves it with one tap."

export interface PathHit {
  ruleId: string
  message: string
}

export function inside(p: string, root: string): boolean {
  return p === root || p.startsWith(root === "/" ? "/" : root + "/")
}

export function isLedgerPath(abs: string, home: string): boolean {
  return inside(abs, path.join(home, ".local/state/harness"))
}

export function isHarnessConfigPath(abs: string, home: string): boolean {
  return (
    /\/\.claude\/settings[^/]*\.json$/.test(abs) ||
    /^opencode\.jsonc?$/.test(path.basename(abs)) ||
    inside(abs, path.join(home, ".config/opencode/plugins")) ||
    inside(abs, path.join(home, ".config/harness"))
  )
}

export function checkPath(
  absPath: string,
  _op: "edit" | "write",
  ctx: { home: string; cwd: string },
): PathHit | null {
  const abs = path.resolve(ctx.cwd, absPath)
  if (isLedgerPath(abs, ctx.home)) return { ruleId: "ledger-write", message: LEDGER_MSG }
  if (isHarnessConfigPath(abs, ctx.home)) return { ruleId: "harness-config-write", message: CONFIG_MSG }
  return null
}
