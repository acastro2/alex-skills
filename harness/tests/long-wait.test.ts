import { afterEach, beforeEach, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import { fromClaude, fromOpenCode } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import type { HarnessEvent } from "../src/types.ts"

const LONG_WAIT_MSG =
  "Do not block more than 60 s. Run it in the background (shell background: true) and do other work, check back with one short read, or prove it a faster way (a direct API call, one targeted check). If it is slow by nature, fix what makes it slow."

let dir: string
let prevStateDir: string | undefined
let prevDisable: string | undefined

beforeEach(() => {
  prevStateDir = process.env.HARNESS_STATE_DIR
  prevDisable = process.env.HARNESS_DISABLE
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-long-wait-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
})

afterEach(() => {
  closeCore()
  if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
  else process.env.HARNESS_STATE_DIR = prevStateDir
  if (prevDisable === undefined) delete process.env.HARNESS_DISABLE
  else process.env.HARNESS_DISABLE = prevDisable
  rmSync(dir, { recursive: true, force: true })
})

const shellEv = (input: Record<string, unknown>): HarnessEvent => ({
  v: 1,
  event: "tool.before",
  tool: "opencode",
  session: "s-lw",
  cwd: "/tmp/opencode",
  time: Date.now(),
  toolName: "shell",
  input: { cwd: "/tmp/opencode", ...input },
})

test("long-wait denies shell timeout over 60000 ms and allows background runs", async () => {
  const denied = await decide(shellEv({ command: "echo hi", timeout: 120_000 }))
  expect(denied.outcome).toBe("deny")
  expect(denied.ruleId).toBe("long-wait")
  expect(denied.message).toBe(LONG_WAIT_MSG)

  const okBg = await decide(shellEv({ command: "echo hi", timeout: 120_000, background: true }))
  expect(okBg.outcome).toBe("allow")

  const okRunBg = await decide(shellEv({ command: "sleep 120", timeout: 120_000, run_in_background: true }))
  expect(okRunBg.outcome).toBe("allow")

  const okAtLimit = await decide(shellEv({ command: "echo hi", timeout: 60_000 }))
  expect(okAtLimit.outcome).toBe("allow")
})

test("long-wait enforces timeout and respects background through fromOpenCode and fromClaude", async () => {
  const ocBg = await decide(
    fromOpenCode("tool.before", {
      sessionID: "s-oc",
      cwd: "/tmp/opencode",
      tool: "shell",
      input: { command: "sleep 120", background: true },
    }),
  )
  expect(ocBg.outcome).toBe("allow")

  const claudeBg = await decide(
    fromClaude("tool.before", {
      session_id: "s-cl",
      cwd: "/tmp/opencode",
      tool_name: "Bash",
      tool_input: { command: "sleep 120", background: true },
    }),
  )
  expect(claudeBg.outcome).toBe("allow")

  const ocTimeout = await decide(
    fromOpenCode("tool.before", {
      sessionID: "s-oc",
      cwd: "/tmp/opencode",
      tool: "shell",
      input: { command: "bun test", timeout: 120_000 },
    }),
  )
  expect(ocTimeout.outcome).toBe("deny")
  expect(ocTimeout.ruleId).toBe("long-wait")
  expect(ocTimeout.message).toBe(LONG_WAIT_MSG)

  const claudeTimeout = await decide(
    fromClaude("tool.before", {
      session_id: "s-cl",
      cwd: "/tmp/opencode",
      tool_name: "Bash",
      tool_input: { command: "bun test", timeout: 120_000 },
    }),
  )
  expect(claudeTimeout.outcome).toBe("deny")
  expect(claudeTimeout.ruleId).toBe("long-wait")
  expect(claudeTimeout.message).toBe(LONG_WAIT_MSG)
})
