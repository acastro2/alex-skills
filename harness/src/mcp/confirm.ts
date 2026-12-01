// Direct client->server MCP elicitation grants: the harness writes the text, and the model never sees or forges the answer.
import type { Database } from "bun:sqlite"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { grant } from "../ledger/authority.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import { resolveGrant, type GrantAction } from "../worktree/approve.ts"
import { spawnGh, type Gh } from "../worktree/merge.ts"

export const ELICIT_TIMEOUT_MS = 5 * 60 * 1000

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
  if (!server || !server.getClientCapabilities()?.elicitation?.form) return { status: "unsupported" }

  const spec = resolveGrant(db, a, run)
  if (!spec.ok) return { status: "invalid", message: spec.message }

  const message = `${spec.question}\n\n${spec.yesDesc}`
  let r: Awaited<ReturnType<Server["elicitInput"]>>
  try {
    r = await server.elicitInput(
      {
        message,
        requestedSchema: {
          type: "object",
          properties: { confirm: { type: "boolean", title: spec.yesLabel } },
          required: ["confirm"],
        },
      },
      { timeout: ELICIT_TIMEOUT_MS },
    )
  } catch (e) {
    const error = e instanceof Error ? e.message : String(e)
    record(db, session, "elicit.failed", error, { action: spec.action, target: spec.target, message })
    return { status: "unanswered", error }
  }

  // Strictly require action === "accept" AND boolean true; any other shape never grants.
  if (r.action === "accept" && r.content !== null && typeof r.content === "object" && r.content.confirm === true) {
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

  if (r.action === "decline" || r.action === "cancel" || (r.action === "accept" && r.content?.confirm === false)) {
    const reason = r.action === "accept" ? "confirm=false" : r.action
    record(db, session, "elicit.declined", reason, { action: spec.action, target: spec.target, response: r.action, message })
    return { status: "declined" }
  }

  const error = `unexpected elicitation response (action=${String(r.action)})`
  record(db, session, "elicit.failed", error, { action: spec.action, target: spec.target, response: r.action, message })
  return { status: "unanswered", error }
}
