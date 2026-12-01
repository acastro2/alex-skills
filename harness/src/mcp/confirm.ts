// Direct client->server MCP elicitation: the harness writes the text, and the model never sees or forges the answer.
import type { Database } from "bun:sqlite"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { grant } from "../ledger/authority.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import { resolveGrant, type GrantAction } from "../worktree/approve.ts"
import { spawnGh, type Gh } from "../worktree/merge.ts"

export const ELICIT_TIMEOUT_MS = 5 * 60 * 1000

export type ElicitConfirmResult =
  | { status: "accepted" }
  | { status: "declined"; reason: string; response: string }
  | { status: "unsupported" }
  | { status: "failed"; error: string; response?: string }

// Strict single-boolean MCP form elicitation. Accepts ONLY action === "accept" && content.confirm === true.
export async function elicitConfirm(
  server: Server | undefined,
  message: string,
  confirmTitle: string,
): Promise<ElicitConfirmResult> {
  if (!server || !server.getClientCapabilities()?.elicitation?.form) return { status: "unsupported" }

  let r: Awaited<ReturnType<Server["elicitInput"]>>
  try {
    r = await server.elicitInput(
      {
        message,
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean", title: confirmTitle } },
          required: ["confirm"],
        },
      },
      { timeout: ELICIT_TIMEOUT_MS },
    )
  } catch (e) {
    return { status: "failed", error: e instanceof Error ? e.message : String(e) }
  }

  if (r && r.action === "accept" && r.content !== null && typeof r.content === "object" && r.content.confirm === true) {
    return { status: "accepted" }
  }
  if (r && (r.action === "decline" || r.action === "cancel" || (r.action === "accept" && r.content?.confirm === false))) {
    return { status: "declined", reason: r.action === "accept" ? "confirm=false" : r.action, response: r.action }
  }
  return { status: "failed", error: `unexpected elicitation response (action=${String(r?.action)})`, response: String(r?.action) }
}

export interface ElicitGrantArgs {
  action: GrantAction
  repo?: string
  pr?: number
  run_id?: number
  request_id?: string
  cwd?: string
}

export type ElicitGrantResult =
  | { status: "granted" }
  | { status: "declined" }
  | { status: "unsupported" }
  | { status: "unanswered"; error: string }
  | { status: "invalid"; message: string }

function record(db: Database, session: string, event: "elicit.declined" | "elicit.failed", reason: string, data: Record<string, unknown>): void {
  upsertSession(db, { id: session, tool: "unknown" })
  append(db, { session_id: session, event, outcome: "deny", reason, data })
}

export async function elicitGrant(
  server: Server | undefined,
  db: Database,
  session: string,
  a: ElicitGrantArgs,
  run: Gh = spawnGh,
): Promise<ElicitGrantResult> {
  // Check capability before resolveGrant so unsupported clients make no extra gh/db lookups.
  if (!server || !server.getClientCapabilities()?.elicitation?.form) return { status: "unsupported" }

  const spec = resolveGrant(db, a, run)
  if (!spec.ok) return { status: "invalid", message: spec.message }

  const message = `${spec.question}\n\n${spec.yesDesc}`
  const res = await elicitConfirm(server, message, spec.yesLabel)
  if (res.status === "unsupported") return { status: "unsupported" }
  if (res.status === "failed") {
    record(db, session, "elicit.failed", res.error, {
      action: spec.action,
      target: spec.target,
      ...(res.response ? { response: res.response } : {}),
      message,
    })
    return { status: "unanswered", error: res.error }
  }
  if (res.status === "declined") {
    record(db, session, "elicit.declined", res.reason, {
      action: spec.action,
      target: spec.target,
      response: res.response,
      message,
    })
    return { status: "declined" }
  }

  if (spec.kind === "harness") {
    if (!spec.requestId) return { status: "invalid", message: "missing request_id" }
    const req = db.query("select state from requests where id = ?").get(spec.requestId) as { state: string } | null
    if (req?.state !== "open") {
      const reason = `request is ${req?.state ?? "unknown"}`
      record(db, session, "elicit.failed", reason, { action: spec.action, target: spec.target, message })
      return { status: "invalid", message: reason }
    }
  }
  const now = Date.now()
  const cmd = grant(
    db,
    { channel: "elicit", session, isRootSession: true, text: message, now },
    message,
    now,
    {
      kind: spec.kind,
      prs: spec.pr !== null ? [spec.pr] : undefined,
      requestId: spec.requestId ?? undefined,
      target: spec.target,
      message,
    },
  )
  if (cmd.kind === "grant") return { status: "granted" }
  const error = "grant was not recorded"
  record(db, session, "elicit.failed", error, { action: spec.action, target: spec.target, message })
  return { status: "unanswered", error }
}
