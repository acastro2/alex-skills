// OpenCode splits a shell command into resources and drops a leading `cd`, and the old plugin read resources[0] only
// (live bypass 2026-11-29: `echo probe-first && rm -rf X` ran). The plugin now checks every resource in evaluate,
// guards the raw command in execute.before, and checks every file of a patch.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { homedir, tmpdir } from "node:os"
import { join } from "node:path"
import plugin from "../src/adapters/opencode-plugin.ts"
import { closeCore } from "../src/core.ts"
import { openLedger } from "../src/ledger/db.ts"
import { seed } from "../src/ledger/registry.ts"

let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-ocguard-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  db = openLedger()
  seed(db)
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

async function load(directory = "/tmp") {
  const hooks: Record<string, (e: any) => any> = {}
  const hook = async (name: string, fn: (e: any) => any) => void (hooks[name] = fn)
  const dispose = await plugin.setup({
    location: { directory },
    permission: { hook },
    tool: { hook },
    session: { hook, get: async () => ({}), context: async () => [], synthetic: async () => {} },
    event: { subscribe: () => ({ [Symbol.asyncIterator]: () => ({ next: () => new Promise(() => {}) }) }) },
  } as any)
  return { hooks, dispose }
}

const HOME = process.env.HOME || homedir()
const RM = `rm -rf ${HOME}/Developer/zz-guard-probe-does-not-exist`

async function evaluate(action: string, resources: string[], directory?: string) {
  const { hooks, dispose } = await load(directory)
  const e: any = { sessionID: "oc-guard", action, resources }
  await hooks.evaluate(e)
  dispose()
  return e
}

async function raw(tool: string, input: Record<string, unknown>, directory?: string): Promise<string | null> {
  const { hooks, dispose } = await load(directory)
  try {
    await hooks["execute.before"]({ tool, sessionID: "oc-guard", id: "c1", input })
    return null
  } catch (err) {
    return (err as Error).message
  } finally {
    dispose()
  }
}

describe("every resource is checked, not resources[0]", () => {
  test("a harmless first piece does not hide a recursive delete", async () => {
    expect((await evaluate("shell", ["echo probe-first", RM])).effect).toBe("deny")
  })
  test("a delete that is first is still denied", async () => {
    expect((await evaluate("shell", [RM, "echo after"])).effect).toBe("deny")
  })
  test("harmless pieces are allowed", async () => {
    expect((await evaluate("shell", ["git status", "ls"])).effect).toBeUndefined()
  })
  test("a bad path after a good one in a multi-file edit is denied", async () => {
    const e = await evaluate("edit", ["/tmp/ok.txt", join(HOME, ".claude", "settings.json")])
    expect(e.effect).toBe("deny")
  })
})

describe("the raw command is guarded in execute.before", () => {
  test.each(["shell", "bash"])("%s: echo a && rm -rf is denied", async (tool) => {
    expect(await raw(tool, { command: `echo a && ${RM}` })).toContain("Recursive delete")
  })
  test("a heredoc with a delete after it is denied", async () => {
    expect(await raw("shell", { command: `cat <<'EOF' > /tmp/x.txt\nhello\nEOF\n${RM}` })).toContain("Recursive delete")
  })
  test("git status && ls is allowed", async () => {
    expect(await raw("shell", { command: "git status && ls" })).toBeNull()
  })
  test("the workdir is honoured", async () => {
    expect(await raw("shell", { command: "rm -rf /tmp/zz-x", workdir: "/tmp" })).toBeNull()
  })
})

describe("every file of a patch is checked", () => {
  const patch = (...files: string[]) =>
    `*** Begin Patch\n${files.map((f) => `*** Update File: ${f}\n@@\n-a\n+b`).join("\n")}\n*** End Patch`
  test("a harness-config file second in the patch is denied", async () => {
    expect(await raw("patch", { patchText: patch("/tmp/ok.txt", join(HOME, ".claude", "settings.json")) })).not.toBeNull()
  })
  test("a move target is checked too", async () => {
    const text = `*** Begin Patch\n*** Update File: /tmp/a.txt\n*** Move to: ${join(HOME, ".claude", "settings.json")}\n@@\n-a\n+b\n*** End Patch`
    expect(await raw("patch", { patchText: text })).not.toBeNull()
  })
  test("harmless files are allowed", async () => {
    expect(await raw("patch", { patchText: patch("/tmp/a.txt", "/tmp/b.txt") })).toBeNull()
  })
})

describe("the core cannot decide: the pure rules still deny every piece", () => {
  test("evaluate and raw both fail closed", async () => {
    process.env.HARNESS_STATE_DIR = join(dir, "ledger.db", "no-such-dir")
    closeCore()
    expect((await evaluate("shell", ["echo probe-first", RM])).effect).toBe("deny")
    expect(await raw("shell", { command: `echo a && ${RM}` })).toContain("Recursive delete")
    expect((await evaluate("shell", ["git status", "ls"])).effect).toBeUndefined()
  })
})
