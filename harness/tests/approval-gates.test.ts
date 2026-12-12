// Jev approval gates in approve_command: merge (all PR target forms), deployment approvals, and PR review approvals.
import { afterEach, beforeEach, expect, test } from "bun:test"
import type { Database } from "bun:sqlite"
import { mkdirSync, mkdtempSync, rmSync } from "node:fs"
import { join } from "node:path"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import type { judge } from "../src/judgment.ts"
import { openLedger } from "../src/ledger/db.ts"
import { grant } from "../src/ledger/authority.ts"
import { verifyChain } from "../src/ledger/journal.ts"
import { approveCommand } from "../src/worktree/command.ts"
import type { Gh } from "../src/worktree/merge.ts"

let dir: string
let db: Database

beforeEach(() => {
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-approval-gates-"))
  process.env.HARNESS_STATE_DIR = dir
  db = openLedger()
})

afterEach(() => {
  db.close()
  delete process.env.HARNESS_STATE_DIR
  rmSync(dir, { recursive: true, force: true })
})

function makeQuestionServer(name = "opencode"): Server {
  return {
    getClientVersion: () => ({ name, version: "1.0.0" }),
    getClientCapabilities: () => ({}),
  } as unknown as Server
}

function makeElicitServer(onMessage: (msg: string) => void): Server {
  return {
    getClientVersion: () => ({ name: "other-client", version: "1.0.0" }),
    getClientCapabilities: () => ({ elicitation: { form: {} } }),
    elicitInput: async (params: { message: string }) => {
      onMessage(params.message)
      return { action: "accept", content: { confirm: true } }
    },
  } as unknown as Server
}

function gateRows(event: "ci.gate" | "deploy.gate" | "review.gate"): Array<{ outcome: string; data: Record<string, unknown> }> {
  const rows = db
    .query("select outcome, data_json from journal where event = ? order by seq asc")
    .all(event) as { outcome: string; data_json: string }[]
  return rows.map((r) => ({ outcome: r.outcome, data: JSON.parse(r.data_json) }))
}

test("merge by PR URL extracts repo and PR number, runs CI gate, and refuses at 0.9", async () => {
  const seenCalls: string[][] = []
  const fakeJudge: typeof judge = async () => ({ matters: { value: 0.9, source: "jev" } })
  const fakeGh: Gh = (args) => {
    seenCalls.push(args)
    if (args[0] === "pr" && args[1] === "checks") {
      return {
        code: 1,
        stdout: JSON.stringify([{ name: "test", state: "FAILURE", bucket: "fail", workflow: "CI" }]),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return {
        code: 0,
        stdout: JSON.stringify({ title: "Fix billing", files: [{ path: "src/billing.ts" }] }),
        stderr: "",
      }
    }
    return { code: 0, stdout: "", stderr: "" }
  }

  const out = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge https://github.com/acme/app/pull/412 --squash" },
    fakeGh,
    undefined,
    fakeJudge,
  )

  expect(out.ok).toBe(false)
  expect(out.needs_question).toBeUndefined()
  expect(out.message).toStartWith("Refused: CI ")
  expect(out.message).toContain("0.90")
  expect(seenCalls.some((a) => a[0] === "pr" && a[1] === "checks" && a.includes("412") && a.includes("acme/app"))).toBe(true)
  expect(seenCalls.some((a) => a[0] === "pr" && a[1] === "merge")).toBe(false)

  const rows = gateRows("ci.gate")
  expect(rows).toHaveLength(1)
  expect(rows[0]!.outcome).toBe("deny")
  expect(rows[0]!.data).toMatchObject({ pr: 412, repo: "acme/app", p: 0.9, decision: "refuse" })
  expect(verifyChain(db).ok).toBe(true)
})

test("merge by branch name and no target resolve PR via gh pr view, refuse at 0.9, and warn when resolution fails", async () => {
  const fakeJudge: typeof judge = async () => ({ matters: { value: 0.9, source: "jev" } })
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "view" && args.includes("number")) {
      return { code: 0, stdout: JSON.stringify({ number: 518 }), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "checks") {
      return {
        code: 1,
        stdout: JSON.stringify([{ name: "unit", state: "FAILURE", bucket: "fail", workflow: "CI" }]),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return {
        code: 0,
        stdout: JSON.stringify({ title: "Refactor auth", files: [{ path: "src/auth.ts" }] }),
        stderr: "",
      }
    }
    return { code: 0, stdout: "", stderr: "" }
  }

  // Branch name target
  const byBranch = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge feat/auth -R acme/app --squash" },
    fakeGh,
    undefined,
    fakeJudge,
  )
  expect(byBranch.ok).toBe(false)
  expect(byBranch.needs_question).toBeUndefined()
  expect(byBranch.message).toStartWith("Refused: CI ")

  // No target (current branch)
  const current = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge --squash" },
    fakeGh,
    undefined,
    fakeJudge,
  )
  expect(current.ok).toBe(false)
  expect(current.needs_question).toBeUndefined()
  expect(current.message).toStartWith("Refused: CI ")

  // Failed resolution -> existing CI state unknown warn line
  const failGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 1, stdout: "", stderr: "no pull requests found for branch" }
    }
    return { code: 0, stdout: "", stderr: "" }
  }
  const unresolved = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge ghost-branch -R acme/app --squash" },
    failGh,
    undefined,
    fakeJudge,
  )
  expect(unresolved.needs_question).toBe(true)
  const unresolvedQ = unresolved.questions![0]!.question
  expect(unresolvedQ.split("\n")[0]).toBe("🔀 WHAT: Merge acme/app ghost-branch (SQUASH)")
  expect(unresolvedQ).toContain("🟡 CI: state unknown")
  expect(unresolvedQ).toContain("🟡 JEV: unsure (n/a)")

  const rows = gateRows("ci.gate")
  expect(rows).toHaveLength(3)
  expect(rows[0]!.data).toMatchObject({ pr: 518, repo: "acme/app", decision: "refuse" })
  expect(rows[1]!.data).toMatchObject({ pr: 518, repo: null, decision: "refuse" })
  expect(rows[2]!.data).toMatchObject({ decision: "unsure", unknown: true })
  expect(verifyChain(db).ok).toBe(true)
})

function makeDeployGh(opts: {
  planLog: string
  pullRequests?: number[]
  commitPullNum?: number | null
  prListNum?: number
  headSha?: string
}): Gh {
  const headSha = opts.headSha ?? "abc1234567"
  return (args) => {
    const endpoint = args[0] === "api" ? args.slice(1).find((a) => a.startsWith("repos/")) ?? "" : ""
    if (args[0] === "api" && endpoint === "repos/acme/infra/actions/runs/9001") {
      return {
        code: 0,
        stdout: JSON.stringify({
          head_branch: "feat/add-bucket",
          head_sha: headSha,
          pull_requests: opts.pullRequests ?? [88],
        }),
        stderr: "",
      }
    }
    if (args[0] === "api" && endpoint === `repos/acme/infra/commits/${headSha}/pulls`) {
      return {
        code: 0,
        stdout: JSON.stringify(opts.commitPullNum ?? null),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "list") {
      return {
        code: 0,
        stdout: JSON.stringify(opts.prListNum ? [{ number: opts.prListNum }] : []),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return {
        code: 0,
        stdout: JSON.stringify({
          title: "Add analytics S3 bucket",
          files: [{ path: "infra/s3.tf" }],
        }),
        stderr: "",
      }
    }
    if (args[0] === "api" && endpoint === "repos/acme/infra/actions/runs/9001/jobs") {
      return {
        code: 0,
        stdout: JSON.stringify({
          jobs: [
            { id: 101, name: "Lint" },
            { id: 102, name: "Terraform Plan (prod)" },
          ],
        }),
        stderr: "",
      }
    }
    if (args[0] === "api" && endpoint === "repos/acme/infra/actions/jobs/102/logs") {
      if (!args.includes("--allow-escape-sequences")) {
        return { code: 1, stdout: "", stderr: "response contains escape sequences" }
      }
      return { code: 0, stdout: opts.planLog, stderr: "" }
    }
    return { code: 0, stdout: "{}", stderr: "" }
  }
}

test("deployment approval refuses at 0.9, passes with 'matches' and plan summary at 0.1, warns on missing plan, warns on judge timeout", async () => {
  const sampleLog = [
    "2026-12-05T10:00:01.1234567Z \x1b[1m# aws_s3_bucket.analytics will be created\x1b[0m",
    "2026-12-05T10:00:01.2234567Z \x1b[31m# aws_rds_cluster.prod will be destroyed\x1b[0m",
    "2026-12-05T10:00:02.0000000Z \x1b[0m\x1b[1mPlan: 1 to add, 0 to change, 1 to destroy.\x1b[0m",
    "2026-12-05T10:00:02.1000000Z noise line that must not be kept",
  ].join("\n")

  const deployCmd = "gh api repos/acme/infra/actions/runs/9001/pending_deployments -f state=approved -F 'environment_ids[]=12'"

  // 1. Refuse at 0.9 (also exercises pr list fallback when pull_requests is empty)
  let seenState = ""
  const refuseOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: deployCmd },
    makeDeployGh({ planLog: sampleLog, pullRequests: [], prListNum: 88 }),
    undefined,
    async (_qs, state) => {
      seenState = state
      return { matters: { value: 0.9, source: "jev" } }
    },
  )
  expect(refuseOut.ok).toBe(false)
  expect(refuseOut.needs_question).toBeUndefined()
  expect(refuseOut.message).toStartWith("Refused:")
  expect(refuseOut.message).toContain("0.90")
  expect(refuseOut.message).toContain("1 to add, 0 to change, 1 to destroy")
  const parsed = JSON.parse(seenState)
  expect(parsed.title).toBe("Add analytics S3 bucket")
  expect(parsed.files).toEqual(["infra/s3.tf"])
  expect(parsed.plan).toEqual([
    "# aws_s3_bucket.analytics will be created",
    "# aws_rds_cluster.prod will be destroyed",
    "Plan: 1 to add, 0 to change, 1 to destroy.",
  ])

  // 2. Pass at 0.1 -> question starts with Plan summary + "matches"
  const passOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: deployCmd },
    makeDeployGh({ planLog: sampleLog }),
    undefined,
    async () => ({ matters: { value: 0.1, source: "jev" } }),
  )
  expect(passOut.needs_question).toBe(true)
  const passQ = passOut.questions![0]!.question
  expect(passQ.split("\n")[0]).toBe("🚀 WHAT: Approve deploy on acme/infra run 9001")
  expect(passQ).toContain("🟢 PLAN: 1 to add, 0 to change, 1 to destroy")
  expect(passQ).toContain("🟢 JEV: matches the PR (0.10)")

  // 3. No plan lines found -> unsure warn "🟡 PLAN: not found in run 9001"
  let judgeCalled = 0
  const noPlanOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: deployCmd },
    makeDeployGh({ planLog: "2026-12-05T10:00:01Z Initializing provider plugins...\n" }),
    undefined,
    async () => {
      judgeCalled++
      return { matters: { value: 0.9, source: "jev" } }
    },
  )
  expect(noPlanOut.needs_question).toBe(true)
  const noPlanQ = noPlanOut.questions![0]!.question
  expect(noPlanQ).toContain("🟡 PLAN: not found in run 9001")
  expect(noPlanQ).toContain("🟡 JEV: unsure (n/a)")
  expect(judgeCalled).toBe(0)

  // 4. Judge timeout/error -> unsure warn still showing Plan summary
  const timeoutOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: deployCmd },
    makeDeployGh({ planLog: sampleLog }),
    undefined,
    async () => {
      throw new Error("jev timed out")
    },
  )
  expect(timeoutOut.needs_question).toBe(true)
  const timeoutQ = timeoutOut.questions![0]!.question
  expect(timeoutQ).toContain("🟡 PLAN: 1 to add, 0 to change, 1 to destroy")
  expect(timeoutQ).toContain("🟡 JEV: unsure — check before you tap Yes (n/a)")

  const rows = gateRows("deploy.gate")
  expect(rows).toHaveLength(4)
  expect(rows[0]!.outcome).toBe("deny")
  expect(rows[0]!.data).toMatchObject({ repo: "acme/infra", run_id: 9001, decision: "refuse", p: 0.9 })
  expect(rows[1]!.outcome).toBe("allow")
  expect(rows[1]!.data).toMatchObject({ decision: "match", p: 0.1 })
  expect(rows[2]!.data).toMatchObject({ decision: "unsure", unknown: true, p: null })
  expect(rows[3]!.data).toMatchObject({ decision: "unsure", p: null })
  expect(verifyChain(db).ok).toBe(true)
})

test("deployment approval resolves push-to-main PR via commits/<sha>/pulls and warns without calling Jev when no PR exists", async () => {
  const sampleLog = [
    "2026-12-05T10:00:01.1234567Z \x1b[1m# aws_s3_bucket.analytics will be created\x1b[0m",
    "2026-12-05T10:00:02.0000000Z \x1b[0m\x1b[1mPlan: 1 to add, 0 to change, 0 to destroy.\x1b[0m",
  ].join("\n")
  const deployCmd = "gh api repos/acme/infra/actions/runs/9001/pending_deployments -f state=approved -F 'environment_ids[]=12'"

  // (b) pull_requests [] resolves PR via commits/<sha>/pulls
  let seenState = ""
  const resolvedOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: deployCmd },
    makeDeployGh({ planLog: sampleLog, pullRequests: [], commitPullNum: 91 }),
    undefined,
    async (_qs, state) => {
      seenState = state
      return { matters: { value: 0.1, source: "jev" } }
    },
  )
  expect(resolvedOut.needs_question).toBe(true)
  expect(JSON.parse(seenState)).toMatchObject({ pr: 91, title: "Add analytics S3 bucket", files: ["infra/s3.tf"] })

  // (c) no PR anywhere -> warn line "No PR found", judge not called
  let judgeCalls = 0
  const noPrOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: deployCmd },
    makeDeployGh({ planLog: sampleLog, pullRequests: [], commitPullNum: null, headSha: "deadbeef1234" }),
    undefined,
    async () => {
      judgeCalls++
      return { matters: { value: 0.9, source: "jev" } }
    },
  )
  expect(noPrOut.needs_question).toBe(true)
  expect(judgeCalls).toBe(0)
  const noPrQ = noPrOut.questions![0]!.question
  expect(noPrQ).toContain("🟡 PLAN: 1 to add, 0 to change, 0 to destroy (no PR found for deadbee)")
  expect(noPrQ).toContain("🟡 JEV: not asked (n/a)")

  const rows = gateRows("deploy.gate")
  expect(rows).toHaveLength(2)
  expect(rows[0]!.data).toMatchObject({ pr: 91, decision: "match", p: 0.1 })
  expect(rows[1]!.data).toMatchObject({ pr: null, decision: "unsure", p: null, no_pr: true })
  expect(verifyChain(db).ok).toBe(true)
})

test("non-approval gh api calls (state=rejected, GET) skip the deployment gate", async () => {
  let judgeCalls = 0
  const fakeJudge: typeof judge = async () => {
    judgeCalls++
    return { matters: { value: 0.9, source: "jev" } }
  }
  const ghCalls: string[][] = []
  const fakeGh: Gh = (args) => {
    ghCalls.push(args)
    return { code: 0, stdout: "{}", stderr: "" }
  }

  // state=rejected: shell guard allows rejecting a deployment, so approve_command returns Not needed
  const rejOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh api repos/acme/infra/actions/runs/9001/pending_deployments -f state=rejected -F 'environment_ids[]=12'" },
    fakeGh,
    undefined,
    fakeJudge,
  )
  expect(rejOut.ok).toBe(false)
  expect(rejOut.message).toStartWith("Not needed")
  expect(judgeCalls).toBe(0)
  expect(ghCalls).toHaveLength(0)

  // GET call: allowed in shell, returns Not needed, skips gate
  const getOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh api repos/acme/infra/actions/runs/9001/pending_deployments" },
    fakeGh,
    undefined,
    fakeJudge,
  )
  expect(getOut.ok).toBe(false)
  expect(getOut.message).toStartWith("Not needed")
  expect(judgeCalls).toBe(0)
  expect(gateRows("deploy.gate")).toHaveLength(0)
})

test("PR approval refuses at 0.9, warns at 0.5, and journals review.gate", async () => {
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      return {
        code: 0,
        stdout: JSON.stringify({
          title: "Update README typo",
          files: [{ path: "README.md" }, { path: ".env.prod" }],
        }),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "checks") {
      return {
        code: 1,
        stdout: JSON.stringify([{ name: "secret-scan", state: "FAILURE", bucket: "fail", workflow: "Security" }]),
        stderr: "",
      }
    }
    return { code: 0, stdout: "", stderr: "" }
  }

  // Refuse at 0.9
  let seenState = ""
  const refuseOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr review 42 -R acme/app --approve" },
    fakeGh,
    undefined,
    async (_qs, state) => {
      seenState = state
      return { matters: { value: 0.9, source: "jev" } }
    },
  )
  expect(refuseOut.ok).toBe(false)
  expect(refuseOut.needs_question).toBeUndefined()
  expect(refuseOut.message).toStartWith("Refused:")
  expect(refuseOut.message).toContain("0.90")
  const parsed = JSON.parse(seenState)
  expect(parsed.title).toBe("Update README typo")
  expect(parsed.files).toEqual(["README.md", ".env.prod"])
  expect(parsed.failing).toEqual(["secret-scan"])

  // Warn at 0.5 (also test -a short flag + PR URL)
  const warnOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr review https://github.com/acme/app/pull/42 -a" },
    fakeGh,
    undefined,
    async () => ({ matters: { value: 0.5, source: "jev" } }),
  )
  expect(warnOut.needs_question).toBe(true)
  const warnQ = warnOut.questions![0]!.question
  expect(warnQ.split("\n")[0]).toBe("✅ WHAT: APPROVE review on https://github.com/acme/app/pull/42")
  expect(warnQ).toContain("🟡 JEV: unsure — check before you tap Yes (0.50)")

  const rows = gateRows("review.gate")
  expect(rows).toHaveLength(2)
  expect(rows[0]!.outcome).toBe("deny")
  expect(rows[0]!.data).toMatchObject({ pr: 42, repo: "acme/app", decision: "refuse", p: 0.9 })
  expect(rows[1]!.outcome).toBe("allow")
  expect(rows[1]!.data).toMatchObject({ pr: 42, repo: "acme/app", decision: "unsure", p: 0.5 })
  expect(verifyChain(db).ok).toBe(true)
})

test("gate factors render sorted Why line on unsure and refuse and journal factors", async () => {
  const fakeGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") {
      return {
        code: 1,
        stdout: JSON.stringify([{ name: "prod-plan", state: "FAILURE", bucket: "fail", workflow: "Deploy" }]),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return {
        code: 0,
        stdout: JSON.stringify({ title: "Update prod IAM", files: [{ path: "infra/iam.tf" }] }),
        stderr: "",
      }
    }
    return { code: 0, stdout: "", stderr: "" }
  }

  let seenKeys: string[] = []
  const unsureOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge 88 -R acme/infra --squash" },
    fakeGh,
    undefined,
    async (qs) => {
      seenKeys = Object.keys(qs)
      return {
        matters: { value: 0.55, source: "jev" },
        covers: { value: 0.7, source: "jev" },
        flaky: { value: 0.4, source: "jev" },
        prod: { value: 0.9, source: "jev" },
      }
    },
  )
  expect(seenKeys).toEqual(["matters", "covers", "flaky", "prod"])
  expect(unsureOut.needs_question).toBe(true)
  const q = unsureOut.questions![0]!.question
  expect(q).toContain("🟡 JEV: unsure — check before you tap Yes (0.55 — gates prod 0.90, covers the change 0.70, looks flaky/infra 0.40)")

  const refuseOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge 88 -R acme/infra --squash" },
    fakeGh,
    undefined,
    async () => ({
      matters: { value: 0.9, source: "jev" },
      covers: { value: 0.8, source: "jev" },
      flaky: { value: 0.1, source: "jev" },
      prod: { value: 0.95, source: "jev" },
    }),
  )
  expect(refuseOut.ok).toBe(false)
  expect(refuseOut.needs_question).toBeUndefined()
  expect(refuseOut.message).toContain("Why")
  expect(refuseOut.message.split("\n")[1]).toBe("Why 0.90: gates prod 0.95, covers the change 0.80, looks flaky/infra 0.10")

  const rows = gateRows("ci.gate")
  expect(rows).toHaveLength(2)
  expect(rows[0]!.data).toMatchObject({ p: 0.55, decision: "unsure", factors: { covers: 0.7, flaky: 0.4, prod: 0.9 } })
  expect(rows[1]!.data).toMatchObject({ p: 0.9, decision: "refuse", factors: { covers: 0.8, flaky: 0.1, prod: 0.95 } })
  expect(verifyChain(db).ok).toBe(true)
})

test("deployment approval reads plan from 'apply', reports expired log on ran job, skips skipped jobs, and labels non-IaC runs", async () => {
  const deployCmd = "gh api repos/acme/infra/actions/runs/9001/pending_deployments -f state=approved -F 'environment_ids[]=12'"
  const sampleLog = [
    "2026-12-05T10:00:01.1234567Z # aws_s3_bucket.analytics will be created",
    "2026-12-05T10:00:02.0000000Z Plan: 1 to add, 0 to change, 0 to destroy.",
  ].join("\n")

  const makeJobGh = (
    jobs: Array<{ id: number; name: string; conclusion?: string | null }>,
    logRes: { code: number; stdout: string; stderr: string },
    onLogCall?: (id: string) => void,
  ): Gh => (args) => {
    const endpoint = args[0] === "api" ? args.slice(1).find((a) => a.startsWith("repos/")) ?? "" : ""
    if (args[0] === "api" && endpoint === "repos/acme/infra/actions/runs/9001") {
      return { code: 0, stdout: JSON.stringify({ head_branch: "main", head_sha: "abc1234", pull_requests: [88] }), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ title: "Add analytics bucket", files: [{ path: "infra/s3.tf" }] }), stderr: "" }
    }
    if (args[0] === "api" && endpoint === "repos/acme/infra/actions/runs/9001/jobs") {
      return { code: 0, stdout: JSON.stringify({ jobs }), stderr: "" }
    }
    const logMatch = /^repos\/acme\/infra\/actions\/jobs\/(\d+)\/logs$/.exec(endpoint)
    if (args[0] === "api" && logMatch) {
      onLogCall?.(logMatch[1]!)
      return logRes
    }
    return { code: 0, stdout: "{}", stderr: "" }
  }

  // 1. Plan found in job named "apply"
  let seenState = ""
  const applyOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: deployCmd },
    makeJobGh([{ id: 201, name: "apply", conclusion: "success" }], { code: 0, stdout: sampleLog, stderr: "" }),
    undefined,
    async (_qs, state) => {
      seenState = state
      return { matters: { value: 0.1, source: "jev" } }
    },
  )
  expect(applyOut.needs_question).toBe(true)
  expect(applyOut.questions![0]!.question).toContain("🟢 PLAN: 1 to add, 0 to change, 0 to destroy")
  expect(applyOut.questions![0]!.question).toContain("🟢 JEV: matches the PR (0.10)")
  expect(JSON.parse(seenState).plan).toEqual([
    "# aws_s3_bucket.analytics will be created",
    "Plan: 1 to add, 0 to change, 0 to destroy.",
  ])

  // 2. Real 404/BlobNotFound on a job that ran -> log expired
  let judgeCalls = 0
  const expiredOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: deployCmd },
    makeJobGh(
      [{ id: 201, name: "apply", conclusion: "success" }],
      { code: 1, stdout: "", stderr: "gh: HTTP 404 <Error><Code>BlobNotFound</Code></Error>" },
    ),
    undefined,
    async () => {
      judgeCalls++
      return { matters: { value: 0.9, source: "jev" } }
    },
  )
  expect(expiredOut.needs_question).toBe(true)
  expect(judgeCalls).toBe(0)
  expect(expiredOut.questions![0]!.question).toContain("🟡 PLAN: log expired for run 9001")
  expect(expiredOut.questions![0]!.question).toContain("🟡 JEV: unsure (n/a)")

  // 3. Skipped "apply" job is skipped before log read and never labeled expired
  const skippedLogCalls: string[] = []
  const skippedOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: deployCmd },
    makeJobGh(
      [
        { id: 200, name: "guard", conclusion: "success" },
        { id: 201, name: "apply", conclusion: "skipped" },
      ],
      { code: 1, stdout: "", stderr: "gh: HTTP 404 <Error><Code>BlobNotFound</Code></Error>" },
      (id) => skippedLogCalls.push(id),
    ),
    undefined,
    async () => {
      judgeCalls++
      return { matters: { value: 0.9, source: "jev" } }
    },
  )
  expect(skippedOut.needs_question).toBe(true)
  expect(skippedLogCalls).toEqual([])
  expect(skippedOut.questions![0]!.question).toContain("🟡 PLAN: no IaC plan in this run (guard)")
  expect(skippedOut.questions![0]!.question).toContain("🟡 JEV: not asked (n/a)")

  // 4. ECS-style run with job "deploy production" and no plan lines -> no-IaC line
  const ecsOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: deployCmd },
    makeJobGh(
      [{ id: 301, name: "deploy production", conclusion: "success" }],
      { code: 0, stdout: "2026-12-05T10:00:01Z Rolling out ECS service...\n", stderr: "" },
    ),
    undefined,
    async () => {
      judgeCalls++
      return { matters: { value: 0.9, source: "jev" } }
    },
  )
  expect(ecsOut.needs_question).toBe(true)
  expect(judgeCalls).toBe(0)
  expect(ecsOut.questions![0]!.question).toContain("🟡 PLAN: no IaC plan in this run (deploy production)")
  expect(ecsOut.questions![0]!.question).toContain("🟡 JEV: not asked (n/a)")

  const rows = gateRows("deploy.gate")
  expect(rows).toHaveLength(4)
  expect(rows[0]!.data).toMatchObject({ decision: "match", p: 0.1 })
  expect(rows[1]!.data).toMatchObject({ decision: "unsure", unknown: true, log_expired: true, p: null })
  expect(rows[2]!.data).toMatchObject({ decision: "unsure", unknown: true, no_iac: true, p: null })
  expect(rows[2]!.data.log_expired).toBeUndefined()
  expect(rows[3]!.data).toMatchObject({ decision: "unsure", unknown: true, no_iac: true, p: null })
  expect(verifyChain(db).ok).toBe(true)
})

test("one PR per objective: 2nd+ merge in same workstream adds first line without refusing; 1st merge and no-workstream omit it", async () => {
  const greenGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "checks") {
      return {
        code: 0,
        stdout: JSON.stringify([{ name: "test", state: "SUCCESS", bucket: "pass", workflow: "CI" }]),
        stderr: "",
      }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return {
        code: 0,
        stdout: JSON.stringify({ state: "MERGED", autoMergeRequest: null, title: "Ship auth", files: [{ path: "src/auth.ts" }] }),
        stderr: "",
      }
    }
    return { code: 0, stdout: "", stderr: "" }
  }
  const passJudge: typeof judge = async () => ({ matters: { value: 0.1, source: "jev" } })

  // No workstream -> no line even after an earlier merge.
  const noWsMsgs: string[] = []
  const noWs1 = await approveCommand(
    makeElicitServer((m) => noWsMsgs.push(m)),
    db,
    { session: "s-nows", command: "gh pr merge 10 -R acme/app --squash" },
    greenGh,
    undefined,
    passJudge,
  )
  expect(noWs1.ok).toBe(true)
  const noWs2 = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s-nows", command: "gh pr merge 11 -R acme/app --squash" },
    greenGh,
    undefined,
    passJudge,
  )
  expect(noWs2.needs_question).toBe(true)
  expect(noWs2.questions![0]!.question).not.toContain("Why not the same PR?")

  // Active workstream with objective "Ship auth".
  db.query("insert into sessions(id, tool, started_at) values(?, 'opencode', ?)").run("s-ws", Date.now())
  db.query("insert into workstreams(id, owner_session_id, repo, title, objective, state, updated_at) values(?, ?, ?, ?, ?, 'active', ?)").run(
    "ws-auth",
    "s-ws",
    "acme/app",
    "Auth",
    "Ship auth",
    Date.now(),
  )

  // 1st merge in workstream -> no "Why not the same PR?" line.
  const firstOffer = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s-ws", command: "gh pr merge 42 -R acme/app --squash" },
    greenGh,
    undefined,
    passJudge,
  )
  expect(firstOffer.needs_question).toBe(true)
  expect(firstOffer.questions![0]!.question).not.toContain("Why not the same PR?")

  // Approve and execute 1st merge via elicitation so command.approved is recorded for ws-auth.
  const elicitMsgs: string[] = []
  const firstRun = await approveCommand(
    makeElicitServer((m) => elicitMsgs.push(m)),
    db,
    { session: "s-ws", command: "gh pr merge 42 -R acme/app --squash" },
    greenGh,
    undefined,
    passJudge,
  )
  expect(firstRun.ok).toBe(true)
  expect(elicitMsgs[0]).not.toContain("Why not the same PR?")

  // A non-merge approval (PR review) in the same workstream does not count as a merge.
  const reviewRun = await approveCommand(
    makeElicitServer(() => {}),
    db,
    { session: "s-ws", command: "gh pr review 42 -R acme/app --approve" },
    greenGh,
    undefined,
    passJudge,
  )
  expect(reviewRun.ok).toBe(true)

  // 2nd merge in same workstream -> adds first line, does not refuse.
  const secondOffer = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s-ws", command: "gh pr merge https://github.com/acme/app/pull/43 --squash", reason: "Follow-up fix" },
    greenGh,
    undefined,
    passJudge,
  )
  expect(secondOffer.needs_question).toBe(true)
  expect(secondOffer.questions![0]!.question).toContain(
    '🟡 WARNING: Why not the same PR? This is merge #2 for objective "Ship auth". Earlier: acme/app#42.',
  )

  // Execute 2nd merge -> 3rd merge lists both earlier PRs.
  const secondRun = await approveCommand(
    makeElicitServer((m) => elicitMsgs.push(m)),
    db,
    { session: "s-ws", command: "gh pr merge https://github.com/acme/app/pull/43 --squash" },
    greenGh,
    undefined,
    passJudge,
  )
  expect(secondRun.ok).toBe(true)
  expect(elicitMsgs[1]!).toContain(
    '🟡 WARNING: Why not the same PR? This is merge #2 for objective "Ship auth". Earlier: acme/app#42.',
  )

  const thirdOffer = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s-ws", command: "gh pr merge 44 -R acme/app --squash" },
    greenGh,
    undefined,
    passJudge,
  )
  expect(thirdOffer.needs_question).toBe(true)
  expect(thirdOffer.questions![0]!.question).toContain(
    '🟡 WARNING: Why not the same PR? This is merge #3 for objective "Ship auth". Earlier: acme/app#42, acme/app#43.',
  )
  expect(verifyChain(db).ok).toBe(true)
})

test("preflights refuse before asking: empty pending_deployments, --delete-branch with merge queue, and CONFLICTING PR", async () => {
  let judgeCalls = 0
  const spyJudge: typeof judge = async () => {
    judgeCalls++
    return { matters: { value: 0.1, source: "jev" } }
  }

  // (a) pending_deployments returning [] refuses before question/elicit
  let elicited = 0
  const emptyPendingGh: Gh = (args) => {
    const endpoint = args[0] === "api" ? args.slice(1).find((a) => a.startsWith("repos/")) ?? "" : ""
    if (args[0] === "api" && endpoint === "repos/acme/infra/actions/runs/9001/pending_deployments") {
      return { code: 0, stdout: "[]", stderr: "" }
    }
    return { code: 0, stdout: "{}", stderr: "" }
  }
  const deployOut = await approveCommand(
    makeElicitServer(() => {
      elicited++
    }),
    db,
    { session: "s1", command: "gh api repos/acme/infra/actions/runs/9001/pending_deployments -f state=approved -F 'environment_ids[]=12'" },
    emptyPendingGh,
    undefined,
    spyJudge,
  )
  expect(deployOut.ok).toBe(false)
  expect(deployOut.needs_question).toBeUndefined()
  expect(deployOut.message).toBe("Refused: no pending deployment requests on run 9001.")
  expect(elicited).toBe(0)
  expect(judgeCalls).toBe(0)
  const deployRows = gateRows("deploy.gate")
  expect(deployRows).toHaveLength(1)
  expect(deployRows[0]!.outcome).toBe("deny")
  expect(deployRows[0]!.data).toMatchObject({ repo: "acme/infra", run_id: 9001, decision: "refuse", no_pending: true })

  // (b) gh pr merge ... --delete-branch when GraphQL mergeQueue.id is non-null strips --delete-branch,
  // offers the stripped command with a note, and executes without --delete-branch even if re-called with the original command
  const mqCalls: string[][] = []
  let graphqlCalls = 0
  const mqGh: Gh = (args) => {
    mqCalls.push(args)
    if (args[0] === "pr" && args[1] === "view" && args.includes("mergeable,baseRefName")) {
      return { code: 0, stdout: JSON.stringify({ mergeable: "MERGEABLE", baseRefName: "main" }), stderr: "" }
    }
    if (args[0] === "api" && args[1] === "graphql") {
      graphqlCalls++
      return { code: 0, stdout: JSON.stringify({ data: { repository: { mergeQueue: { id: "MQ_123" } } } }), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "checks") {
      return { code: 0, stdout: JSON.stringify([{ name: "test", state: "SUCCESS", bucket: "pass", workflow: "CI" }]), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "view" && args.includes("state,autoMergeRequest")) {
      return { code: 0, stdout: JSON.stringify({ state: "OPEN", autoMergeRequest: { enabledAt: "2026-12-10T00:00:00Z" } }), stderr: "" }
    }
    return { code: 0, stdout: "", stderr: "" }
  }
  const mqOut = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge 412 -R acme/app --squash --delete-branch" },
    mqGh,
    undefined,
    spyJudge,
  )
  expect(mqOut.needs_question).toBe(true)
  expect(mqOut.questions![0]!.question).toContain("🔀 WHAT: Merge acme/app#412 (SQUASH)")
  expect(mqOut.questions![0]!.question).toContain("Note: stripped --delete-branch (merge queue enabled on main).")
  expect(mqOut.questions![0]!.question).not.toContain("--squash --delete-branch")
  expect(judgeCalls).toBe(0)
  expect(graphqlCalls).toBe(1)

  // Grant for the stripped command target and re-call with the original --delete-branch command
  grant(
    db,
    { channel: "question", session: "s1", isRootSession: true, text: "Yes, run it" },
    "Yes, run it",
    Date.now(),
    { kind: "merge", target: "cmd gh pr merge 412 -R acme/app --squash" },
  )
  const mqExec = await approveCommand(
    makeQuestionServer("opencode"),
    db,
    { session: "s1", command: "gh pr merge 412 -R acme/app --squash --delete-branch" },
    mqGh,
    undefined,
    spyJudge,
  )
  expect(mqExec.ok).toBe(true)
  expect(graphqlCalls).toBe(1)
  const mergeCall = mqCalls.find((a) => a[0] === "pr" && a[1] === "merge")
  expect(mergeCall).toEqual(["pr", "merge", "412", "-R", "acme/app", "--squash"])

  // (c) gh pr merge ... when mergeable is "CONFLICTING" refuses before question/elicit
  const conflictGh: Gh = (args) => {
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ mergeable: "CONFLICTING", baseRefName: "main" }), stderr: "" }
    }
    return { code: 0, stdout: "", stderr: "" }
  }
  const conflictOut = await approveCommand(
    makeElicitServer(() => {
      elicited++
    }),
    db,
    { session: "s1", command: "gh pr merge 413 -R acme/app --squash" },
    conflictGh,
    undefined,
    spyJudge,
  )
  expect(conflictOut.ok).toBe(false)
  expect(conflictOut.needs_question).toBeUndefined()
  expect(conflictOut.message).toBe("Refused: PR #413 has merge conflicts. Rebase or merge base first, then ask again.")
  expect(elicited).toBe(0)
  expect(judgeCalls).toBe(0)

  // (d) environment_ids[] mismatch refuses before asking Alex
  const envMismatchGh: Gh = (args) => {
    const endpoint = args[0] === "api" ? args.slice(1).find((a) => a.startsWith("repos/")) ?? "" : ""
    if (args[0] === "api" && endpoint === "repos/acme/infra/actions/runs/9001/pending_deployments") {
      return { code: 0, stdout: JSON.stringify([{ environment: { id: 12, name: "prod" } }]), stderr: "" }
    }
    return { code: 0, stdout: "{}", stderr: "" }
  }
  const envMismatchOut = await approveCommand(
    makeElicitServer(() => {
      elicited++
    }),
    db,
    { session: "s1", command: "gh api repos/acme/infra/actions/runs/9001/pending_deployments -f state=approved -F 'environment_ids[]=99'" },
    envMismatchGh,
    undefined,
    spyJudge,
  )
  expect(envMismatchOut.ok).toBe(false)
  expect(envMismatchOut.needs_question).toBeUndefined()
  expect(envMismatchOut.message).toBe("Refused: environment_id(s) 99 are not pending on run 9001. Pending: 12 (prod).")
  expect(elicited).toBe(0)
  expect(judgeCalls).toBe(0)

  // (e) pending_deployments becoming empty between approval and execution skips POST cleanly
  let pendingChecks = 0
  let postCalls = 0
  const raceGh: Gh = (args) => {
    const endpoint = args[0] === "api" ? args.slice(1).find((a) => a.startsWith("repos/")) ?? "" : ""
    if (args[0] === "api" && endpoint === "repos/acme/infra/actions/runs/9001/pending_deployments") {
      if (args.includes("-f") || args.includes("-F")) {
        postCalls++
        return { code: 1, stdout: "", stderr: "HTTP 422: should not have fired POST" }
      }
      pendingChecks++
      return {
        code: 0,
        stdout: pendingChecks === 1 ? JSON.stringify([{ environment: { id: 12, name: "prod" } }]) : "[]",
        stderr: "",
      }
    }
    if (args[0] === "api" && endpoint === "repos/acme/infra/actions/runs/9001") {
      return { code: 0, stdout: JSON.stringify({ head_branch: "main", head_sha: "abc1234", pull_requests: [88] }), stderr: "" }
    }
    if (args[0] === "pr" && args[1] === "view") {
      return { code: 0, stdout: JSON.stringify({ title: "Deploy prod", files: [{ path: "infra/s3.tf" }] }), stderr: "" }
    }
    if (args[0] === "api" && endpoint === "repos/acme/infra/actions/runs/9001/jobs") {
      return { code: 0, stdout: JSON.stringify({ jobs: [{ id: 301, name: "deploy production", conclusion: "success" }] }), stderr: "" }
    }
    if (args[0] === "api" && endpoint === "repos/acme/infra/actions/jobs/301/logs") {
      return { code: 0, stdout: "Rolling out...\n", stderr: "" }
    }
    return { code: 0, stdout: "{}", stderr: "" }
  }
  const raceOut = await approveCommand(
    makeElicitServer(() => {
      elicited++
    }),
    db,
    { session: "s1", command: "gh api repos/acme/infra/actions/runs/9001/pending_deployments -f state=approved -F 'environment_ids[]=12'" },
    raceGh,
    undefined,
    spyJudge,
  )
  expect(raceOut.ok).toBe(false)
  expect(raceOut.message).toBe(
    "No pending deployment requests remain on run 9001 (already approved, rejected, or cancelled while waiting for confirmation).",
  )
  expect(elicited).toBe(1)
  expect(pendingChecks).toBe(2)
  expect(postCalls).toBe(0)

  const allDeployRows = gateRows("deploy.gate")
  expect(allDeployRows.some((r) => r.outcome === "deny" && r.data.env_mismatch === true)).toBe(true)

  const ciRows = gateRows("ci.gate")
  expect(ciRows).toHaveLength(2)
  expect(ciRows[0]!.outcome).toBe("allow")
  expect(ciRows[0]!.data).toMatchObject({ pr: 412, repo: "acme/app", decision: "strip", merge_queue_delete_branch_stripped: true })
  expect(ciRows[1]!.outcome).toBe("deny")
  expect(ciRows[1]!.data).toMatchObject({ pr: 413, repo: "acme/app", decision: "refuse", conflicting: true })
  expect(verifyChain(db).ok).toBe(true)
})
