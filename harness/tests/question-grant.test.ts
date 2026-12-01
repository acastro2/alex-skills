// Question-tool grants: offer binding, strict refusal on tamper/mismatch, target isolation, and shell-guard coverage.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdtempSync, rmSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { fromClaude, fromOpenCode } from "../src/adapters/normalize.ts"
import { closeCore, decide } from "../src/core.ts"
import { command, GRANT_TTL_MS } from "../src/ledger/authority.ts"
import { openLedger } from "../src/ledger/db.ts"
import { integrity } from "../src/ledger/integrity.ts"
import { verifyChain } from "../src/ledger/journal.ts"
import { checkShell, type ShellCtx } from "../src/shell/rules.ts"
import { approveRun, askGrant } from "../src/worktree/approve.ts"
import { mergePr, type Gh } from "../src/worktree/merge.ts"

let dir: string
let db: Database

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-qgrant-"))
  process.env.HARNESS_STATE_DIR = dir
  delete process.env.HARNESS_DISABLE
  db = openLedger()
})

afterEach(() => {
  closeCore()
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

const ocOutput = (question: string, label: string) =>
  `User has answered your questions: "${question}"="${label}". You can now continue with the user's answers in mind.`

// What the OpenCode plugin really hands tool.after: the question tool's raw result, through the real normalizer
// (opencode.tool.question returns { output: { answers }, content, metadata }; seen live 2026-11-30).
const ocLive = (question: string, label: string) =>
  fromOpenCode("tool.after", {
    sessionID: "x",
    tool: "question",
    input: {},
    result: { output: { answers: [[label]] }, content: ocOutput(question, label), metadata: { answers: [[label]] } },
  }).output!

async function askAndAnswer(o: {
  session: string
  questions: unknown[]
  output: string
  time: number
  parentSession?: string | null
  tool?: "opencode" | "claude"
}) {
  const tool = o.tool ?? "opencode"
  const toolName = tool === "claude" ? "askuserquestion" : "question"
  await decide({
    v: 1,
    event: "tool.before",
    tool,
    session: o.session,
    parentSession: o.parentSession ?? null,
    cwd: dir,
    time: o.time,
    toolName,
    input: { questions: o.questions },
  })
  return decide({
    v: 1,
    event: "tool.after",
    tool,
    session: o.session,
    parentSession: o.parentSession ?? null,
    cwd: dir,
    time: o.time + 1,
    toolName,
    input: { questions: o.questions },
    output: o.output,
  })
}

test("(a) offer -> question.asked -> OpenCode Yes grants one scoped token; replaying the answer grants nothing", async () => {
  const now = Date.now()
  const offer = askGrant(db, { session: "s1", action: "merge-admin", repo: "acastro2/alex-skills", pr: 42, now })
  expect(offer.ok).toBe(true)
  if (!offer.ok) return

  const q = offer.questions[0]
  const yes = q.options[0].label
  expect(offer.target).toBe("merge-admin acastro2/alex-skills#42")

  await askAndAnswer({ session: "s1", questions: offer.questions, output: ocLive(q.question, yes), time: now + 10 })

  const tokens = db.query("select id, kind, target, pr, expires_at from tokens").all() as {
    id: string
    kind: string
    target: string | null
    pr: number | null
    expires_at: number
  }[]
  expect(tokens).toHaveLength(1)
  expect(tokens[0]).toMatchObject({ kind: "merge", target: "merge-admin acastro2/alex-skills#42", pr: 42 })

  const grantRow = db
    .query("select data_json from journal where event = 'grant' order by seq desc limit 1")
    .get() as { data_json: string } | null
  expect(JSON.parse(grantRow!.data_json)).toMatchObject({
    channel: "question",
    offer_id: offer.offer_id,
    target: "merge-admin acastro2/alex-skills#42",
    token_id: tokens[0]!.id,
  })
  expect(integrity(db).ok).toBe(true)
  expect(verifyChain(db).ok).toBe(true)

  // Replaying the same answer against the same offer must grant nothing.
  await askAndAnswer({ session: "s1", questions: offer.questions, output: ocOutput(q.question, yes), time: now + 20 })
  expect((db.query("select count(*) as n from tokens").get() as { n: number }).n).toBe(1)
})

test("(b) rejects No, altered text, extra option, non-root session, expired offer, multi-select, and Claude No map", async () => {
  const now = Date.now()
  const countTokens = () => (db.query("select count(*) as n from tokens").get() as { n: number }).n

  const o1 = askGrant(db, { session: "s1", action: "merge", repo: "acastro2/alex-skills", pr: 10, now })
  expect(o1.ok).toBe(true)
  if (!o1.ok) return
  const q1 = o1.questions[0]
  const yes1 = q1.options[0].label

  // 1. Answer "No"
  await askAndAnswer({ session: "s1", questions: o1.questions, output: ocOutput(q1.question, "No"), time: now + 5 })
  await askAndAnswer({ session: "s1", questions: o1.questions, output: ocLive(q1.question, "No"), time: now + 5 })
  expect(countTokens()).toBe(0)

  // 2. Question text altered by one char
  const alteredQ = { ...q1, question: q1.question.replace("?", "!") }
  await askAndAnswer({ session: "s1", questions: [alteredQ], output: ocOutput(alteredQ.question, yes1), time: now + 6 })
  expect(countTokens()).toBe(0)

  // 3. Extra option added, option description altered or missing, or header altered
  const extraOptQ = { ...q1, options: [...q1.options, { label: "Maybe", description: "extra" }] }
  await askAndAnswer({ session: "s1", questions: [extraOptQ], output: ocOutput(q1.question, yes1), time: now + 7 })
  const alteredDescQ = { ...q1, options: [{ ...q1.options[0], description: "only reads the PR" }, q1.options[1]] }
  await askAndAnswer({ session: "s1", questions: [alteredDescQ], output: ocOutput(q1.question, yes1), time: now + 7 })
  const missingDescQ = { ...q1, options: [{ label: q1.options[0].label }, q1.options[1]] }
  await askAndAnswer({ session: "s1", questions: [missingDescQ], output: ocOutput(q1.question, yes1), time: now + 7 })
  const alteredHeaderQ = { ...q1, header: "Read PR" }
  await askAndAnswer({ session: "s1", questions: [alteredHeaderQ], output: ocOutput(q1.question, yes1), time: now + 7 })
  expect(countTokens()).toBe(0)

  // 4. Multi-select output with extra label / typed free answer
  await askAndAnswer({ session: "s1", questions: o1.questions, output: ocOutput(q1.question, `${yes1}, No`), time: now + 8 })
  await askAndAnswer({ session: "s1", questions: o1.questions, output: ocOutput(q1.question, `${yes1} please`), time: now + 9 })
  expect(countTokens()).toBe(0)

  // 5. Claude-format answers map with "No"
  const claudeEv = fromClaude("tool.after", {
    session_id: "s1",
    cwd: dir,
    tool_name: "AskUserQuestion",
    tool_input: { questions: o1.questions },
    tool_response: { questions: o1.questions, answers: { [q1.question]: "No" } },
  })
  claudeEv.time = now + 10
  await decide(claudeEv)
  expect(countTokens()).toBe(0)

  // 6. Non-root session
  const oChild = askGrant(db, { session: "child-1", action: "merge", repo: "acastro2/alex-skills", pr: 10, now })
  expect(oChild.ok).toBe(true)
  if (!oChild.ok) return
  await askAndAnswer({
    session: "child-1",
    parentSession: "parent-1",
    questions: oChild.questions,
    output: ocOutput(oChild.questions[0].question, oChild.questions[0].options[0].label),
    time: now + 11,
  })
  expect(countTokens()).toBe(0)

  // 7. Offer older than 30 min
  const old = now - GRANT_TTL_MS - 60_000
  const oOld = askGrant(db, { session: "s2", action: "merge", repo: "acastro2/alex-skills", pr: 11, now: old })
  expect(oOld.ok).toBe(true)
  if (!oOld.ok) return
  await askAndAnswer({
    session: "s2",
    questions: oOld.questions,
    output: ocOutput(oOld.questions[0].question, oOld.questions[0].options[0].label),
    time: now,
  })
  expect(countTokens()).toBe(0)
})

test("(c) plain merge token cannot admin-merge; merge-admin passes --admin; approve_run with no token runs nothing", async () => {
  const now = Date.now()
  const calls: string[][] = []
  let isMerged = false
  const fakeGh: Gh = (args) => {
    if (args[0] === "auth") return { code: 0, stdout: "tok-acastro2\n", stderr: "" }
    if (args[1] === "view") return { code: 0, stdout: JSON.stringify({ state: isMerged ? "MERGED" : "OPEN", baseRefName: "main" }), stderr: "" }
    if (args[0] === "api" && args[1]?.includes("/rules/branches/")) return { code: 0, stdout: "[]", stderr: "" }
    if (args[1] === "merge") isMerged = true
    if (args[0] === "api" && /^repos\/[^/]+\/[^/]+$/.test(args[1] ?? "")) return { code: 0, stdout: "[true,true,true]", stderr: "" }
    calls.push(args)
    if (args[0] === "api" && args[1]?.includes("pending_deployments") && !args.includes("POST")) {
      return { code: 0, stdout: JSON.stringify([{ environment: { id: 777, name: "prod" } }]), stderr: "" }
    }
    return { code: 0, stdout: "", stderr: "" }
  }

  // Plain merge token (both question-granted and typed MERGE-OK) cannot run mergePr with admin:true.
  const plainOffer = askGrant(db, { session: "s1", action: "merge", repo: "acastro2/alex-skills", pr: 15, now })
  expect(plainOffer.ok).toBe(true)
  if (!plainOffer.ok) return
  await askAndAnswer({
    session: "s1",
    questions: plainOffer.questions,
    output: ocOutput(plainOffer.questions[0].question, plainOffer.questions[0].options[0].label),
    time: now + 5,
  })
  command(db, { channel: "prompt", session: "s1", isRootSession: true, text: "MERGE-OK 15", now: now + 6 })

  expect(mergePr(db, { session: "s1", repo: "acastro2/alex-skills", pr: 15, admin: true }, fakeGh).ok).toBe(false)
  expect(calls).toHaveLength(0)

  // A merge-admin token runs gh with --admin.
  const adminOffer = askGrant(db, { session: "s1", action: "merge-admin", repo: "acastro2/alex-skills", pr: 15, now: now + 10 })
  expect(adminOffer.ok).toBe(true)
  if (!adminOffer.ok) return
  await askAndAnswer({
    session: "s1",
    questions: adminOffer.questions,
    output: ocOutput(adminOffer.questions[0].question, adminOffer.questions[0].options[0].label),
    time: now + 15,
  })
  const merged = mergePr(db, { session: "s1", repo: "acastro2/alex-skills", pr: 15, admin: true }, fakeGh)
  expect(merged.ok).toBe(true)
  expect(calls).toEqual([["pr", "merge", "15", "--repo", "acastro2/alex-skills", "--rebase", "--admin"]])

  // approve_run with no token runs nothing.
  calls.length = 0
  expect(approveRun(db, { session: "s1", repo: "acastro2/alex-skills", run_id: 99 }, fakeGh).ok).toBe(false)
  expect(calls).toHaveLength(0)

  // approve_run with a valid run token posts approval for all pending environment_ids.
  const runOffer = askGrant(db, { session: "s1", action: "run", repo: "acastro2/alex-skills", run_id: 99, now: now + 20 }, fakeGh)
  expect(runOffer.ok).toBe(true)
  if (!runOffer.ok) return
  expect(runOffer.questions[0].question).toContain("environments: prod")
  await askAndAnswer({
    session: "s1",
    questions: runOffer.questions,
    output: ocOutput(runOffer.questions[0].question, runOffer.questions[0].options[0].label),
    time: now + 25,
  })
  calls.length = 0
  const approved = approveRun(db, { session: "s1", repo: "acastro2/alex-skills", run_id: 99 }, fakeGh)
  expect(approved.ok).toBe(true)
  expect(calls.at(-1)).toEqual([
    "api",
    "-X",
    "POST",
    "repos/acastro2/alex-skills/actions/runs/99/pending_deployments",
    "-F",
    "environment_ids[]=777",
    "-f",
    "state=approved",
    "-f",
    "comment=Approved by Alex via harness",
  ])
})

test("(d) shell guard denies PR approve, pending_deployments API, admin merge, and GraphQL approvals under merge-in-shell", () => {
  const ctx: ShellCtx = { cwd: dir, home: "/home/u", repoRoot: dir, allowRoots: ["/tmp"], isTrackedOrIgnored: () => false, branch: "feat" }
  const denied = [
    "gh pr review 5 --approve",
    "gh pr review 5 -a",
    "gh api -X POST repos/o/r/actions/runs/9/pending_deployments",
    "gh api repos/o/r/actions/runs/9/pending_deployments -f state=approved",
    "gh pr merge 5 --admin --rebase",
    "gh api graphql -f query='mutation { approveDeployments(input: {}) { clientMutationId } }'",
    "gh api graphql -f query='mutation { addPullRequestReview(input: {event: APPROVE}) { pullRequestReview { id } } }'",
    "python3 -c \"import requests; requests.post('https://api.github.com/repos/o/r/actions/runs/9/pending_deployments', json={'state':'approved'})\"",
  ]
  for (const line of denied) {
    const hit = checkShell(line, ctx)
    expect(hit?.ruleId).toBe("merge-in-shell")
    expect(hit?.message).toContain("ask_grant")
  }
  expect(checkShell("gh api repos/o/r/actions/runs/9/pending_deployments --jq '.[].environment.name'", ctx)).toBeNull()
  expect(checkShell("gh pr review 5 --comment -b 'lgtm'", ctx)).toBeNull()
  expect(checkShell("gh pr review 5 -r -b 'needs fixes'", ctx)).toBeNull()
})
