// Journaled question-tool offers (Claude Code and OpenCode) and direct client->server MCP elicitation (other clients).
import type { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { grant } from "../ledger/authority.ts"
import { getMeta } from "../ledger/db.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import { ulid } from "../ledger/ulid.ts"

export const ELICIT_TIMEOUT_MS = 5 * 60 * 1000

export type ElicitConfirmResult =
  | { status: "accepted"; message: string }
  | { status: "declined"; reason: string; response: string; message: string }
  | { status: "unsupported" }
  | { status: "failed"; error: string; response?: string; message: string }

export interface OfferOption {
  label: string
  description: string
}

export interface OfferQuestion {
  header: string
  question: string
  options: [OfferOption, OfferOption]
  multiSelect?: false
}

export interface QuestionOfferResponse {
  ok: false
  needs_question: true
  questions: [OfferQuestion]
  message: string
}

const isClaudeClient = (name: string | undefined): boolean => /^claude/i.test(name ?? "")

// Claude Code remote/phone (iOS app) cannot render MCP elicitation forms and hangs until ELICIT_TIMEOUT_MS
// (verified live 2026-12-02). OpenCode shares one MCP process across chats in a folder and broadcasts
// elicitation to all of them (verified live 2026-12-01). Both use their in-chat question tool instead
// (AskUserQuestion in Claude Code, question in OpenCode), carrying the real session id to tool.after.
export const questionToolClient = (name: string | undefined): boolean => /^(opencode|claude)/i.test(name ?? "")

export function createQuestionOffer(
  db: Database,
  o: {
    session: string
    kind: "merge" | "harness"
    target: string
    requestId?: string | null
    header: string
    question: string
    options: [OfferOption, OfferOption]
    multiSelect?: false
    message: string
    now?: number
  },
): QuestionOfferResponse {
  const now = o.now ?? Date.now()
  const offerId = ulid(now)
  upsertSession(db, { id: o.session, tool: "unknown" })
  append(db, {
    session_id: o.session,
    event: "grant.offer",
    outcome: "allow",
    data: {
      offer_id: offerId,
      kind: o.kind,
      target: o.target,
      request_id: o.requestId ?? null,
      header: o.header,
      question: o.question,
      options: o.options.map((x) => x.label),
      descriptions: o.options.map((x) => x.description),
      yes_label: o.options[0].label,
      session: o.session,
      time: now,
    },
    time: now,
  })
  const q: OfferQuestion = {
    header: o.header,
    question: o.question,
    options: o.options,
    ...(o.multiSelect === false ? { multiSelect: false } : {}),
  }
  return {
    ok: false,
    needs_question: true,
    questions: [q],
    message: o.message,
  }
}

// Non-Claude/non-OpenCode MCP clients must tick a required confirm field, and only accept + confirm === true counts:
// OpenCode 2.4.3 answered a fieldless form by itself (~50 ms, no form shown, seen live 2026-12-01).
export async function elicitConfirm(
  server: Server | undefined,
  message: string,
  yesLabel: string,
): Promise<ElicitConfirmResult> {
  if (!server || !server.getClientCapabilities()?.elicitation?.form) return { status: "unsupported" }

  const fullMessage = message
  let r: Awaited<ReturnType<Server["elicitInput"]>>
  try {
    r = await server.elicitInput(
      {
        message: fullMessage,
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean", title: yesLabel } },
          required: ["confirm"],
        },
      },
      { timeout: ELICIT_TIMEOUT_MS },
    )
  } catch (e) {
    return { status: "failed", error: e instanceof Error ? e.message : String(e), message: fullMessage }
  }

  const confirmed = r?.content != null && typeof r.content === "object" && r.content.confirm === true
  if (r && r.action === "accept" && confirmed) return { status: "accepted", message: fullMessage }
  if (r && (r.action === "decline" || r.action === "cancel" || r.action === "accept")) {
    return { status: "declined", reason: r.action, response: r.action, message: fullMessage }
  }
  return {
    status: "failed",
    error: `unexpected elicitation response (action=${String(r?.action)})`,
    response: String(r?.action),
    message: fullMessage,
  }
}

export interface ElicitGrantArgs {
  request_id: string
  cwd?: string
}

export type ElicitGrantResult =
  | { status: "granted" }
  | { status: "declined" }
  | { status: "unsupported" }
  | { status: "unanswered"; error: string }
  | { status: "invalid"; message: string }

function commitSubject(repoDir: string, sha: string): string {
  if (repoDir && existsSync(repoDir)) {
    const g = Bun.spawnSync(["git", "log", "-1", "--format=%s", sha], { cwd: repoDir, stdout: "pipe", stderr: "ignore" })
    if (g.exitCode === 0) {
      const s = g.stdout.toString().trim()
      if (s) return s
    }
  }
  return "(commit subject unavailable)"
}

function record(db: Database, session: string, event: "elicit.declined" | "elicit.failed", reason: string, data: Record<string, unknown>): void {
  upsertSession(db, { id: session, tool: "unknown" })
  append(db, { session_id: session, event, outcome: "deny", reason, data })
}

function harnessApplySpec(
  db: Database,
  a: ElicitGrantArgs,
): { ok: true; requestId: string; target: string; message: string } | { ok: false; message: string } {
  if (!a.request_id || typeof a.request_id !== "string") return { ok: false, message: "missing request_id" }
  const req = db
    .query("select id, sha, digest, state from requests where id = ?")
    .get(a.request_id) as { id: string; sha: string; digest: string; state: string } | null
  if (!req) return { ok: false, message: `unknown request: ${a.request_id}` }
  if (req.state !== "open") return { ok: false, message: `request is ${req.state}` }

  const repoDir = getMeta(db, `request_repo:${req.id}`) ?? a.cwd ?? process.cwd()
  const rawSubject = commitSubject(repoDir, req.sha).replace(/\s+/g, " ").replace(/"/g, "'").slice(0, 120).trim()
  const subject = rawSubject.endsWith("?") ? rawSubject.slice(0, -1) : rawSubject
  const sha8 = req.sha.slice(0, 8)
  const digest8 = req.digest.slice(0, 8)
  const target = `harness-apply ${req.id}`
  const message = `Apply harness change ${sha8} (digest ${digest8}): ${subject}?\n\nOne-time grant, valid 2 min, to apply harness change ${sha8} (digest ${digest8}).`
  return { ok: true, requestId: req.id, target, message }
}

export function offerHarnessApply(
  db: Database,
  session: string,
  a: ElicitGrantArgs,
  clientName?: string,
): QuestionOfferResponse | { ok: false; message: string } {
  const spec = harnessApplySpec(db, a)
  if (!spec.ok) return spec
  const claude = isClaudeClient(clientName)
  return createQuestionOffer(db, {
    session,
    kind: "harness",
    target: spec.target,
    requestId: spec.requestId,
    header: "Apply patch",
    question: spec.message,
    options: [
      { label: "Yes, apply", description: "Applies this harness change once, now." },
      { label: "No", description: "Nothing runs." },
    ],
    ...(claude ? { multiSelect: false as const } : {}),
    message: claude
      ? "Pass `questions` verbatim to AskUserQuestion, then call harness_apply again with the same request_id."
      : "Pass `questions` verbatim to the question tool, then call harness_apply again with the same request_id.",
  })
}

export async function elicitGrant(
  server: Server | undefined,
  db: Database,
  session: string,
  a: ElicitGrantArgs,
): Promise<ElicitGrantResult> {
  // Check capability before reading the request so unsupported clients make no extra db/git lookups.
  if (!server || !server.getClientCapabilities()?.elicitation?.form) return { status: "unsupported" }

  const spec = harnessApplySpec(db, a)
  if (!spec.ok) return { status: "invalid", message: spec.message }
  const { requestId, target, message: baseMessage } = spec

  const res = await elicitConfirm(server, baseMessage, "Yes, apply")
  if (res.status === "unsupported") return { status: "unsupported" }
  if (res.status === "failed") {
    record(db, session, "elicit.failed", res.error, {
      action: "harness-apply",
      target,
      ...(res.response ? { response: res.response } : {}),
      message: res.message,
    })
    return { status: "unanswered", error: res.error }
  }
  if (res.status === "declined") {
    record(db, session, "elicit.declined", res.reason, {
      action: "harness-apply",
      target,
      response: res.response,
      message: res.message,
    })
    return { status: "declined" }
  }

  const latest = db.query("select state from requests where id = ?").get(requestId) as { state: string } | null
  if (latest?.state !== "open") {
    const reason = `request is ${latest?.state ?? "unknown"}`
    record(db, session, "elicit.failed", reason, { action: "harness-apply", target, message: res.message })
    return { status: "invalid", message: reason }
  }

  const now = Date.now()
  const cmd = grant(
    db,
    { channel: "elicit", session, isRootSession: true, text: res.message, now },
    res.message,
    now,
    { kind: "harness", requestId, target, message: res.message },
  )
  if (cmd.kind === "grant") return { status: "granted" }
  const error = "grant was not recorded"
  record(db, session, "elicit.failed", error, { action: "harness-apply", target, message: res.message })
  return { status: "unanswered", error }
}
