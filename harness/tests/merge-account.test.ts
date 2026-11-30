import { beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { command } from "../src/ledger/authority.ts"
import { accountFor, mergePr } from "../src/worktree/merge.ts"

// A merge must speak as the repo owner: acastro2 repos fail as an Enterprise Managed User on the work account.
let db: Database
beforeEach(() => {
  process.env.HARNESS_STATE_DIR = mkdtempSync(join(tmpdir(), "harness-merge-"))
  db = openLedger()
})

// The grant only counts when it comes from Alex's own first line, so the test grants it the same way.
const grant = (pr: number) =>
  command(db, { channel: "prompt", session: "s1", isRootSession: true, text: `MERGE-OK ${pr}`, now: Date.now() })

const GH_USER = "acastro2"

test("an acastro2 repo merges with the acastro2 token, other repos use the default account", () => {
  const own = { code: 0, stdout: "", stderr: "" }
  const seen: { args: string[]; token?: string }[] = []
  const run = (args: string[], env?: Record<string, string>) => {
    if (args[0] === "auth") return { code: 0, stdout: "tok-acastro2\n", stderr: "" }
    seen.push({ args, token: env?.GH_TOKEN })
    return own
  }
  expect(accountFor("acastro2/alex-skills")).toBe(GH_USER)
  expect(accountFor("ChamberlainGroup-myQ-Shared/builder-hub")).toBeNull()

  grant(3)
  expect(mergePr(db, { session: "s1", repo: "acastro2/alex-skills", pr: 3 }, run).ok).toBe(true)
  expect(seen.at(-1)?.token).toBe("tok-acastro2")

  grant(4)
  expect(mergePr(db, { session: "s1", repo: "acme/thing", pr: 4 }, run).ok).toBe(true)
  expect(seen.at(-1)?.token).toBeUndefined()
})

test("when the default account hits the EMU wall, it retries once as the repo owner", () => {
  const calls: (string | undefined)[] = []
  const run = (args: string[], env?: Record<string, string>) => {
    if (args[0] === "auth") return { code: 0, stdout: "tok-acastro2\n", stderr: "" }
    calls.push(env?.GH_TOKEN)
    return env?.GH_TOKEN
      ? { code: 0, stdout: "", stderr: "" }
      : { code: 1, stdout: "", stderr: "GraphQL: Unauthorized: As an Enterprise Managed User, you cannot access this content" }
  }
  grant(7)
  const r = mergePr(db, { session: "s1", repo: "acastro2/mac-bootstrap", pr: 7 }, run)
  expect(r.ok).toBe(true)
  expect(r.message).toContain("as acastro2")
  expect(calls.filter((t) => t === "tok-acastro2").length).toBeGreaterThan(0)
})
