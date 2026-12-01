// The `harness` MCP server (D29, D34): typed tools for what an agent does on purpose.
// It offers tools only. Enforcement stays in the hooks, and the kill switch stays the ledger flag.
import type { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import { join } from "node:path"
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"
import { holds, isOff } from "../ledger/authority.ts"
import { requestRun, status as jobsStatus } from "../jobs/jobs.ts"
import { openLedger } from "../ledger/db.ts"
import { integrity } from "../ledger/integrity.ts"
import { verifyChain } from "../ledger/journal.ts"
import { RULES, mode, seed } from "../ledger/registry.ts"
import { keepProcess, workstreamUpdate, worktreeNew } from "../worktree/lifecycle.ts"
import { approvePr, approveRun, askGrant } from "../worktree/approve.ts"
import { NEEDS_TOKEN, REPO_RE, mergePr, type Gh } from "../worktree/merge.ts"
import { elicitGrant, type ElicitGrantArgs } from "./confirm.ts"

type Args = Record<string, unknown>
interface Ctx {
  db: Database
  session: string
  server?: Server
  run?: Gh
}
interface Tool {
  name: string
  description: string
  inputSchema: Record<string, unknown>
  annotations: Record<string, boolean>
  run: (args: Args, ctx: Ctx) => unknown | Promise<unknown>
}

const sessionArg = { type: "string", description: "Session id. Optional: the harness uses HARNESS_SESSION when it is set." }
const schema = (properties: Record<string, unknown>, required: string[] = [], extra = false) => ({
  type: "object",
  properties: { ...properties, session: sessionArg },
  required,
  additionalProperties: extra,
})

function str(a: Args, k: string, req: true): string
function str(a: Args, k: string, req?: false): string | undefined
function str(a: Args, k: string, req = false): string | undefined {
  const v = a[k]
  if (v === undefined || v === null) {
    if (req) throw new Error(`missing argument: ${k}`)
    return undefined
  }
  if (typeof v !== "string" || (req && v === "")) throw new Error(`argument ${k} must be a${req ? " non-empty" : ""} string`)
  return v
}
function int(a: Args, k: string, req: true): number
function int(a: Args, k: string, req?: false): number | undefined
function int(a: Args, k: string, req = false): number | undefined {
  const v = a[k]
  if (v === undefined || v === null) {
    if (req) throw new Error(`missing argument: ${k}`)
    return undefined
  }
  if (typeof v !== "number" || !Number.isInteger(v)) throw new Error(`argument ${k} must be an integer`)
  return v
}
function strs(a: Args, k: string): string[] | undefined {
  const v = a[k]
  if (v === undefined || v === null) return undefined
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string")) throw new Error(`argument ${k} must be an array of strings`)
  return v as string[]
}

// A sibling lane ships these modules later. Import one only when its file exists, so a real
// error inside it is not hidden behind "not shipped yet".
async function viaOptional(rel: string, fn: string, notYet: string, call: (f: (...a: unknown[]) => unknown) => unknown) {
  const file = join(import.meta.dir, "..", rel)
  if (!existsSync(file)) return { ok: false, message: notYet }
  const f = ((await import(file)) as Record<string, unknown>)[fn]
  if (typeof f !== "function") return { ok: false, message: `${rel} does not export ${fn}()` }
  return call(f as (...a: unknown[]) => unknown)
}

// The harness-change path runs in a fresh process each call. This server lives as long as its session, and
// Bun keeps the modules it first loaded, so an in-process call would review and apply with stale code
// (seen live 2026-11-25: a review diffed against the wrong base after an apply).
function viaFresh(rel: string, fn: string, args: unknown): unknown {
  const file = join(import.meta.dir, "..", rel)
  const ledger = join(import.meta.dir, "..", "ledger", "db.ts")
  const code = `const m = await import(${JSON.stringify(file)}); const { openLedger } = await import(${JSON.stringify(ledger)});
const db = openLedger(); try { console.log(JSON.stringify(await m[${JSON.stringify(fn)}](db, JSON.parse(process.env.HARNESS_ARGS)))) } finally { db.close() }`
  const p = Bun.spawnSync([process.execPath, "-e", code], { env: { ...process.env, HARNESS_ARGS: JSON.stringify(args) }, stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) throw new Error(p.stderr.toString().trim().split("\n").slice(-3).join(" ") || `${rel} ${fn} failed`)
  return JSON.parse(p.stdout.toString().trim().split("\n").pop() || "null")
}

async function ensureGrant(
  c: Ctx,
  held: string | null,
  a: ElicitGrantArgs,
  needsToken: string,
): Promise<{ ok: true } | { ok: false; result: { ok: false; message: string } }> {
  if (held) return { ok: true }
  const res = await elicitGrant(c.server, c.db, c.session, a, c.run)
  if (res.status === "granted") return { ok: true }
  if (res.status === "declined") return { ok: false, result: { ok: false, message: "Alex said No. Nothing was done." } }
  if (res.status === "invalid") return { ok: false, result: { ok: false, message: res.message } }
  const why = res.status === "unsupported" ? "client does not support elicitation" : res.error
  return {
    ok: false,
    result: {
      ok: false,
      message: `${needsToken.replace(/\.?$/, ".")} Could not ask Alex directly (${why}); use ask_grant and the question tool.`,
    },
  }
}

export const TOOLS: Tool[] = [
  {
    name: "ask_grant",
    description:
      "Fallback when `merge_pr`, `approve_pr`, `approve_run`, or `harness_apply` reports it could not ask Alex directly. Prepares a harness-authored Yes/No question for Alex to grant one action ('merge', 'merge-admin', 'review', 'run', or 'harness-apply'), records a `grant.offer`, and returns a `questions` payload to pass verbatim to the host question tool (keep multiSelect: false on Claude Code). Never ask Alex to type MERGE-OK or HARNESS-OK.",
    inputSchema: schema(
      {
        action: {
          type: "string",
          enum: ["merge", "merge-admin", "review", "run", "harness-apply"],
          description: "Action to request Alex's approval for",
        },
        repo: { type: "string", description: "owner/name, e.g. acastro2/alex-skills (for merge, merge-admin, review, run)" },
        pr: { type: "integer", minimum: 1, description: "Pull request number (for merge, merge-admin, review)" },
        run_id: { type: "integer", minimum: 1, description: "GitHub Actions workflow run id (for run)" },
        request_id: { type: "string", description: "Open harness request id from harness_request (for harness-apply)" },
      },
      ["action"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true },
    run: (a, c) =>
      askGrant(
        c.db,
        {
          session: c.session,
          action: str(a, "action", true),
          repo: str(a, "repo"),
          pr: int(a, "pr"),
          run_id: int(a, "run_id"),
          request_id: str(a, "request_id"),
        },
        c.run,
      ),
  },
  {
    name: "merge_pr",
    description:
      "Merge a pull request (rebase when the repo allows it, else squash, else merge commit). Call this tool directly: it asks Alex itself through MCP elicitation and acts on his Yes. If it reports it could not ask Alex, use `ask_grant` (action 'merge', or 'merge-admin' with admin: true) and the question tool, then call this again. Never ask Alex to type MERGE-OK.",
    inputSchema: schema(
      {
        repo: { type: "string", description: "owner/name, e.g. acastro2/alex-skills" },
        pr: { type: "integer", minimum: 1, description: "Pull request number" },
        admin: {
          type: "boolean",
          description: "Bypass branch protection (--admin). The tool asks Alex for an admin-bypass grant directly; on fallback use `ask_grant` (action 'merge-admin').",
        },
      },
      ["repo", "pr"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    run: async (a, c) => {
      if (a.admin !== undefined && typeof a.admin !== "boolean") throw new Error("argument admin must be a boolean")
      const repo = str(a, "repo", true)
      const pr = int(a, "pr", true)
      const admin = a.admin === true
      if (!REPO_RE.test(repo) || pr <= 0) return mergePr(c.db, { session: c.session, repo, pr, admin }, c.run)
      const action = admin ? "merge-admin" : "merge"
      const target = `${action} ${repo}#${pr}`
      const fallback = admin
        ? `Admin merge needs Alex's token for ${target}: call \`ask_grant\` (action "merge-admin") and pass its question to Alex via the question tool.`
        : NEEDS_TOKEN
      const gate = await ensureGrant(
        c,
        holds(c.db, { kind: "merge", session: c.session, pr, target }),
        { action, repo, pr },
        fallback,
      )
      if (!gate.ok) return gate.result
      return mergePr(c.db, { session: c.session, repo, pr, admin }, c.run)
    },
  },
  {
    name: "approve_pr",
    description:
      "Submit an APPROVE review on a pull request. Call this tool directly: it asks Alex itself through MCP elicitation and acts on his Yes. If it reports it could not ask Alex, use `ask_grant` (action 'review') and the question tool, then call this again.",
    inputSchema: schema(
      {
        repo: { type: "string", description: "owner/name, e.g. acastro2/alex-skills" },
        pr: { type: "integer", minimum: 1, description: "Pull request number" },
        body: { type: "string", description: "Optional review body comment" },
      },
      ["repo", "pr"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    run: async (a, c) => {
      const repo = str(a, "repo", true)
      const pr = int(a, "pr", true)
      const body = str(a, "body")
      if (!REPO_RE.test(repo) || pr <= 0) return approvePr(c.db, { session: c.session, repo, pr, body }, c.run)
      const target = `review ${repo}#${pr}`
      const fallback = `PR review approval needs Alex's token for ${target}: call \`ask_grant\` (action "review") and pass its question to Alex via the question tool.`
      const gate = await ensureGrant(
        c,
        holds(c.db, { kind: "merge", session: c.session, pr, target }),
        { action: "review", repo, pr },
        fallback,
      )
      if (!gate.ok) return gate.result
      return approvePr(c.db, { session: c.session, repo, pr, body }, c.run)
    },
  },
  {
    name: "approve_run",
    description:
      "Approve all currently pending environment deployments of a GitHub Actions workflow run. Call this tool directly: it asks Alex itself through MCP elicitation and acts on his Yes. If it reports it could not ask Alex, use `ask_grant` (action 'run') and the question tool, then call this again.",
    inputSchema: schema(
      {
        repo: { type: "string", description: "owner/name, e.g. acastro2/alex-skills" },
        run_id: { type: "integer", minimum: 1, description: "GitHub Actions workflow run id" },
      },
      ["repo", "run_id"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    run: async (a, c) => {
      const repo = str(a, "repo", true)
      const run_id = int(a, "run_id", true)
      if (!REPO_RE.test(repo) || run_id <= 0) return approveRun(c.db, { session: c.session, repo, run_id }, c.run)
      const target = `run ${repo} ${run_id}`
      const fallback = `Workflow run approval needs Alex's token for ${target}: call \`ask_grant\` (action "run") and pass its question to Alex via the question tool.`
      const gate = await ensureGrant(
        c,
        holds(c.db, { kind: "merge", session: c.session, target }),
        { action: "run", repo, run_id },
        fallback,
      )
      if (!gate.ok) return gate.result
      return approveRun(c.db, { session: c.session, repo, run_id }, c.run)
    },
  },
  {
    name: "worktree_new",
    description:
      "Create your git worktree at ~/.worktrees/<repo>/<name> on a new branch <name>, based on origin/HEAD, and record it. Returns {id, path, branch}. Work in that path; never write in the main checkout.",
    inputSchema: schema(
      {
        name: { type: "string", description: "Branch and folder name: letters, digits, '.', '_', '-'" },
        repo_cwd: { type: "string", description: "Any path inside the repo. Defaults to the server's working directory." },
        workstream_id: { type: "string", description: "Attach to this workstream. Omit to start a new one." },
      },
      ["name"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (a, c) =>
      worktreeNew(c.db, {
        session: c.session,
        repoCwd: str(a, "repo_cwd") ?? process.cwd(),
        name: str(a, "name", true),
        workstreamId: str(a, "workstream_id"),
      }),
  },
  {
    name: "workstream_update",
    description:
      "Change your own workstream entry in the live handoff: title, objective, state, and next steps. Set the objective (one line, 200 chars max) as soon as you know it: every reply opens with it. Add steps, mark steps done by id, or reorder them. Never edit HANDOFF.live.md by hand. Returns the entry with step ids.",
    inputSchema: schema({
      workstream_id: { type: "string", description: "Defaults to your latest open workstream, or a new one." },
      title: { type: "string" },
      objective: { type: "string", maxLength: 200, description: "The overall objective of this workstream in one line. Every reply opens with `**Objective:** <this>. **Now:** <current step>`." },
      state: { type: "string", description: "e.g. active, blocked, done. 'done' removes it from the live view." },
      steps: {
        type: "object",
        properties: {
          add: { type: "array", items: { type: "string" }, description: "New steps, appended in order" },
          done: { type: "array", items: { type: "string" }, description: "Step ids to mark done" },
          reorder: { type: "array", items: { type: "string" }, description: "Step ids in the new order; unlisted steps follow" },
        },
        additionalProperties: false,
      },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (a, c) => {
      const s = a.steps as Args | undefined
      return workstreamUpdate(c.db, {
        session: c.session,
        workstreamId: str(a, "workstream_id"),
        title: str(a, "title"),
        objective: str(a, "objective"),
        state: str(a, "state"),
        steps: s ? { add: strs(s, "add"), done: strs(s, "done"), reorder: strs(s, "reorder") } : undefined,
      })
    },
  },
  {
    name: "keep_process",
    description:
      "Mark a process you started to survive session end (keep=true), or to be killed with it (keep=false). Use keep=true only for a server Alex asked to keep up, and name it in your reply.",
    inputSchema: schema(
      {
        pid: { type: "integer", minimum: 2 },
        keep: { type: "boolean" },
        command: { type: "string", description: "What it runs, for the handoff and the report" },
        port: { type: "integer", minimum: 1, maximum: 65535 },
      },
      ["pid", "keep"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (a, c) => {
      if (typeof a.keep !== "boolean") throw new Error("argument keep must be a boolean")
      return keepProcess(c.db, { session: c.session, pid: int(a, "pid", true), keep: a.keep, command: str(a, "command"), port: int(a, "port") })
    },
  },
  {
    name: "harness_status",
    description:
      "Read the harness state: kill switch, mode of each rule, open grants, live sessions, whether the journal hash chain is intact (chainOk), and integrity: tokens with no journal grant row and bundles that fail their digest check.",
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (_a, c) => {
      const chain = verifyChain(c.db)
      const count = (sql: string, ...p: number[]) => Number((c.db.query(sql).get(...p) as { n: number }).n)
      return {
        session: c.session,
        killSwitch: isOff(c.db),
        rules: Object.fromEntries(RULES.map((r) => [r.id, mode(c.db, r.id)])),
        openGrants: count("select count(*) as n from tokens where used_at is null and expires_at > ?", Date.now()),
        liveSessions: count("select count(*) as n from sessions where ended_at is null"),
        chainOk: chain.ok,
        ...(chain.ok ? {} : { badSeq: chain.badSeq }),
        integrity: integrity(c.db),
      }
    },
  },
  {
    name: "verify",
    description: "Run the acceptance commands in a directory and record the proof bundle. Ships in Phase 3.",
    inputSchema: schema({
      cwd: { type: "string", description: "Directory to run in. Defaults to the server's working directory." },
      commands: { type: "array", items: { type: "string" }, description: "Acceptance commands" },
    }),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (a, c) =>
      viaOptional("proof/verify.ts", "verify", "verify ships in Phase 3", (f) =>
        f(c.db, { session: c.session, cwd: str(a, "cwd") ?? process.cwd(), commands: strs(a, "commands") ?? [] }),
      ),
  },
  {
    name: "harness_request",
    description:
      "Prepare a review for a change to the harness itself. Returns the request id and the rendered review. Show Alex the review, then call `harness_apply` directly (it asks Alex itself; use `ask_grant` only if it reports it could not ask). Never ask Alex to type HARNESS-OK.",
    inputSchema: schema(
      {
        sha: { type: "string", description: "Full 40-character commit sha to apply" },
        cwd: { type: "string", description: "Repo path. Defaults to the server's working directory." },
      },
      ["sha"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (a, c) => viaFresh("proof/apply.ts", "request", { session: c.session, sha: str(a, "sha", true), cwd: str(a, "cwd") }),
  },
  {
    name: "harness_apply",
    description:
      "Apply an approved harness change. Call this tool directly after `harness_request`: it asks Alex itself through MCP elicitation and acts on his Yes. If it reports it could not ask Alex, use `ask_grant` (action 'harness-apply') and the question tool, then call this again.",
    inputSchema: schema(
      {
        request_id: { type: "string", description: "Id from harness_request" },
        cwd: { type: "string", description: "Repo path. Defaults to the server's working directory." },
      },
      ["request_id"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
    run: async (a, c) => {
      const requestId = str(a, "request_id", true)
      const cwd = str(a, "cwd")
      const req = c.db.query("select id, session_id, state from requests where id = ?").get(requestId) as {
        id: string
        session_id: string | null
        state: string
      } | null
      if (!req) return { ok: false, reason: "unknown request" }
      if (req.state !== "open") return { ok: false, reason: `request is ${req.state}` }
      const fallback = "no grant for this request: call ask_grant (action 'harness-apply') and ask Alex with the question tool"
      const gate = await ensureGrant(
        c,
        holds(c.db, { kind: "harness", session: req.session_id ?? "", requestId: req.id }),
        { action: "harness-apply", request_id: requestId, cwd },
        fallback,
      )
      if (!gate.ok) return gate.result
      return viaFresh("proof/apply.ts", "apply", { requestId, cwd })
    },
  },
  {
    name: "jobs_status",
    description: "List the scheduled harness jobs with their last run and result.",
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    run: (_a, c) => ({ jobs: jobsStatus(c.db) }),
  },
  {
    name: "job_run_now",
    description: "Ask the running `harness serve` to run one scheduled job now, outside its schedule. It starts within about 10 seconds; read the result with jobs_status.",
    inputSchema: schema({ name: { type: "string", description: "Job name from jobs_status" } }, ["name"]),
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: (a, c) => requestRun(c.db, str(a, "name", true)),
  },
  {
    // Spike (2026-12-01): can this host show Alex an MCP elicitation form? Grants nothing, writes nothing.
    name: "elicit_probe",
    description:
      "Spike only. Report the MCP client's capabilities and, if it offers elicitation, ask Alex a harmless Yes/No through it and return his answer. Grants nothing.",
    inputSchema: schema({}),
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
    run: async (_a, c) => {
      const caps = c.server?.getClientCapabilities() ?? null
      const client = c.server?.getClientVersion() ?? null
      if (!caps?.elicitation) return { client, capabilities: caps, elicited: false, note: "client does not offer elicitation" }
      const started = Date.now()
      try {
        const r = await c.server!.elicitInput({
          message: "Harness elicitation probe: tap Yes to prove this form reaches you. Nothing is granted.",
          requestedSchema: {
            type: "object",
            properties: { confirm: { type: "boolean", title: "Yes, the form reached me" } },
            required: ["confirm"],
          },
        })
        return { client, capabilities: caps, elicited: true, action: r.action, content: r.content ?? null, ms: Date.now() - started }
      } catch (e) {
        return { client, capabilities: caps, elicited: false, error: e instanceof Error ? e.message : String(e), ms: Date.now() - started }
      }
    },
  },
]

export function createAgentServer(db: Database, opts?: { run?: Gh }): Server {
  const server = new Server({ name: "harness", version: "1.0.0" }, { capabilities: { tools: {} } })

  server.setRequestHandler(ListToolsRequestSchema, async () => ({
    tools: TOOLS.map(({ run: _run, ...t }) => ({ ...t, title: t.name })),
  }))

  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const tool = TOOLS.find((t) => t.name === req.params.name)
    if (!tool) return { isError: true, content: [{ type: "text", text: `unknown tool: ${req.params.name}` }] }
    const args = (req.params.arguments ?? {}) as Args
    try {
      // HARNESS_SESSION wins, so a model cannot name another session's id to borrow its token.
      const session = process.env.HARNESS_SESSION || str(args, "session") || server.getClientVersion()?.name || "unknown"
      const result = await tool.run(args, { db, session, server, run: opts?.run })
      const structured = (typeof result === "object" && result !== null ? result : { result }) as Record<string, unknown>
      return { content: [{ type: "text", text: JSON.stringify(structured, null, 2) }], structuredContent: structured }
    } catch (e) {
      return { isError: true, content: [{ type: "text", text: e instanceof Error ? e.message : String(e) }] }
    }
  })
  return server
}

if (import.meta.main) {
  const db = openLedger()
  seed(db)
  await createAgentServer(db).connect(new StdioServerTransport())
  console.error("harness MCP server running on stdio")
}
