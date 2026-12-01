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
  let merged = false
  const run = (args: string[], env?: Record<string, string>) => {
    if (args[0] === "auth") return { code: 0, stdout: "tok-acastro2\n", stderr: "" }
    if (args[1] === "view") return { code: 0, stdout: JSON.stringify({ state: merged ? "MERGED" : "OPEN", baseRefName: "main" }), stderr: "" }
    if (args[1] === "merge") merged = true
    seen.push({ args, token: env?.GH_TOKEN })
    return own
  }
  expect(accountFor("acastro2/alex-skills")).toBe(GH_USER)
  expect(accountFor("ChamberlainGroup-myQ-Shared/builder-hub")).toBeNull()

  grant(3)
  expect(mergePr(db, { session: "s1", repo: "acastro2/alex-skills", pr: 3 }, run).ok).toBe(true)
  expect(seen.at(-1)?.token).toBe("tok-acastro2")

  grant(4)
  merged = false
  expect(mergePr(db, { session: "s1", repo: "acme/thing", pr: 4 }, run).ok).toBe(true)
  expect(seen.at(-1)?.token).toBeUndefined()
})

test("no false 'Merged': auto-merge only, rebase refused, merge queue, already merged (seen live 2026-11-30/12-01)", () => {
  let rules = "[]"
  let state = "OPEN"
  const merges: string[][] = []
  const run = (args: string[]) => {
    if (args[0] === "auth") return { code: 0, stdout: "", stderr: "" }
    if (args[0] === "api" && args[1]?.includes("/rules/branches/")) return { code: 0, stdout: rules, stderr: "" }
    if (args[0] === "api") return { code: 0, stdout: "[false,false,true]", stderr: "" }
    if (args[1] === "view") return { code: 0, stdout: JSON.stringify({ state, baseRefName: "main", autoMergeRequest: { mergeMethod: "MERGE" } }), stderr: "" }
    merges.push(args)
    return { code: 0, stdout: "", stderr: "" }
  }
  // exit 0 but only auto-merge, on a repo that refuses rebase
  grant(9)
  const r = mergePr(db, { session: "s1", repo: "acme/canon", pr: 9 }, run)
  expect(r.ok).toBe(false)
  expect(r.message).toContain("NOT merged")
  expect(merges.at(-1)).toContain("--merge")
  expect(merges.at(-1)).not.toContain("--rebase")
  // a base that requires a merge queue: enqueue with --auto and no method, report QUEUED
  rules = '["merge_queue","pull_request"]'
  grant(10)
  const q = mergePr(db, { session: "s1", repo: "acme/hub", pr: 10, admin: false }, run)
  expect(q.message).toContain("QUEUED, not merged yet")
  expect(merges.at(-1)).toEqual(["pr", "merge", "10", "--repo", "acme/hub", "--auto"])
  // already merged: says so and runs no merge
  state = "MERGED"
  const n = merges.length
  grant(11)
  expect(mergePr(db, { session: "s1", repo: "acme/hub", pr: 11 }, run).message).toContain("already merged")
  expect(merges.length).toBe(n)
})

test("when the default account hits the EMU wall, it retries once as the repo owner", () => {
  const calls: (string | undefined)[] = []
  let merged = false
  const run = (args: string[], env?: Record<string, string>) => {
    if (args[0] === "auth") return { code: 0, stdout: "tok-acastro2\n", stderr: "" }
    calls.push(env?.GH_TOKEN)
    if (env?.GH_TOKEN && args[1] === "merge") merged = true
    return env?.GH_TOKEN
      ? { code: 0, stdout: args[1] === "view" ? JSON.stringify({ state: merged ? "MERGED" : "OPEN", baseRefName: "main" }) : "", stderr: "" }
      : { code: 1, stdout: "", stderr: "GraphQL: Unauthorized: As an Enterprise Managed User, you cannot access this content" }
  }
  grant(7)
  const r = mergePr(db, { session: "s1", repo: "acastro2/mac-bootstrap", pr: 7 }, run)
  expect(r.ok).toBe(true)
  expect(r.message).toContain("as acastro2")
  expect(calls.filter((t) => t === "tok-acastro2").length).toBeGreaterThan(0)
})
