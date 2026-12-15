// Rule: a green bundle must not rest on a test that cannot catch a wrong patch. On the changed source lines,
// verify samples up to 4 operator mutants, reruns the acceptance commands on each mutant, and returns partial
// when any mutant survives (the commands still pass). Every mutant killed keeps the green.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { dirname, join } from "node:path"
import { openLedger } from "../src/ledger/db.ts"
import { verify } from "../src/proof/verify.ts"

let dir: string
let repo: string
let db: Database

function g(cwd: string, ...args: string[]): string {
  const p = Bun.spawnSync(["git", ...args], { cwd, stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) throw new Error(`git ${args.join(" ")}: ${p.stderr.toString()}`)
  return p.stdout.toString().trim()
}

function commit(files: Record<string, string>, msg = "c"): string {
  for (const [f, text] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, f)), { recursive: true })
    writeFileSync(join(repo, f), text)
  }
  g(repo, "add", "-A")
  g(repo, "commit", "-q", "-m", msg)
  return g(repo, "rev-parse", "HEAD")
}

const ver = (o: Partial<Parameters<typeof verify>[1]> & { commands: string[] }) => verify(db, { session: "s1", cwd: repo, ...o })

// ok(0) is true only for >=, so the >= -> > mutant is killed here.
const STRONG = `node --input-type=module -e "import { ok } from './src/limit.js'; if (!ok(0) || ok(-1)) process.exit(1)"`
// ok(1) is true for both >= and >, so the same mutant survives here.
const WEAK = `node --input-type=module -e "import { ok } from './src/limit.js'; if (!ok(1)) process.exit(1)"`

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "harness-mutation-")))
  process.env.HARNESS_STATE_DIR = join(dir, "state")
  db = openLedger()
  repo = join(dir, "repo")
  mkdirSync(repo)
  g(repo, "init", "-q", "-b", "main")
  g(repo, "config", "user.name", "t")
  g(repo, "config", "user.email", "t@t")
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

describe("changed-line mutation gate", () => {
  test("M1: given a test that kills the changed-line mutant, when verify runs, then it is green and records the score", async () => {
    const base = commit({ "src/limit.js": "export const ok = (n) => n > 0\n" })
    commit({ "src/limit.js": "export const ok = (n) => n >= 0\n" }, "change boundary")
    const b = await ver({ commands: [STRONG], baseSha: base })
    expect(b.verdict).toBe("green")
    expect(b.did.mutation).toMatchObject({ checked: 1, killed: 1, survived: 0, score: 1 })
  })

  test("M2: given a test that lets the changed-line mutant survive, when verify runs, then it is partial with the survivor named", async () => {
    const base = commit({ "src/limit.js": "export const ok = (n) => n > 0\n" })
    commit({ "src/limit.js": "export const ok = (n) => n >= 0\n" }, "change boundary")
    const b = await ver({ commands: [WEAK], baseSha: base })
    expect(b.verdict).toBe("partial")
    expect(b.verified.reason).toContain("mutation survived")
    expect(b.did.mutation).toMatchObject({ checked: 1, killed: 0, survived: 1, score: 0 })
    expect(b.did.mutation.survivors[0]).toMatchObject({ file: "src/limit.js", line: 1 })
  })

  test("M3: given only a docs change, when verify runs, then no mutation check runs", async () => {
    const base = commit({ "src/limit.js": "export const ok = (n) => n > 0\n", "docs/readme.md": "old\n" })
    commit({ "docs/readme.md": "new\n" }, "docs")
    const b = await ver({ commands: ["test -f docs/readme.md"], baseSha: base })
    expect(b.verdict).toBe("green")
    expect(b.did.mutation).toBeUndefined()
  })

  test("M4: given more than 4 changed lines with candidates, when verify runs, then it checks at most 4 mutants", async () => {
    const lines = Array.from({ length: 6 }, (_, i) => `export const f${i} = (x) => x >= ${i}`).join("\n") + "\n"
    const baseLines = Array.from({ length: 6 }, (_, i) => `export const f${i} = (x) => x > ${i}`).join("\n") + "\n"
    const base = commit({ "src/limit.js": baseLines })
    commit({ "src/limit.js": lines }, "six candidates")
    const b = await ver({ commands: ["test -f src/limit.js"], baseSha: base })
    expect(b.verdict).toBe("partial")
    expect(b.did.mutation.checked).toBe(4)
    expect(b.did.mutation.survived).toBe(4)
    expect(b.did.mutation.survivors).toHaveLength(4)
  })
})
