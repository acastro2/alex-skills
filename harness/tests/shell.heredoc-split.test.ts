import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { checkShell } from "../src/shell/rules.ts"
import { shellCtx } from "../src/shell/ctx.ts"

// Postmortem docs/postmortems/2026-11-29-heredoc-split.md: the real 404-line call from the mutation worker.
// Its heredoc body holds its own `EOF` line (line 204), so the shell ran lines 205-404 as commands.
const CALL = readFileSync(join(import.meta.dir, "fixtures", "heredoc-split-2026-11-29.sh.txt"), "utf8")
const CWD = "/home/acastro20.guest/.worktrees/skills/mut-kill/harness"
const lines = CALL.split("\n")

test("the real heredoc-split call is denied", () => {
  expect(lines.length).toBeGreaterThan(400)
  expect(checkShell(CALL, shellCtx(CWD))?.ruleId).toBeTruthy()
})

test("the deny comes from the lines after the real end of the heredoc, not from the heredoc text", () => {
  const end = lines.findIndex((l, i) => i > 0 && l === "EOF")
  expect(end).toBe(203)
  expect(checkShell(lines.slice(0, end + 1).join("\n") + "\n", shellCtx(CWD))).toBeNull()
  expect(checkShell(lines.slice(end + 1).join("\n"), shellCtx(CWD))?.ruleId).toBe("recursive-delete")
})
