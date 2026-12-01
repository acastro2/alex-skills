// Direct client->server MCP elicitation: the harness writes the text, and the model never sees or forges the answer.
import type { Database } from "bun:sqlite"
import { existsSync } from "node:fs"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { grant } from "../ledger/authority.ts"
import { getMeta } from "../ledger/db.ts"
import { append, upsertSession } from "../ledger/journal.ts"

export const ELICIT_TIMEOUT_MS = 5 * 60 * 1000

export type ElicitConfirmResult =
  | { status: "accepted"; message: string }
  | { status: "declined"; reason: string; response: string; message: string }
  | { status: "unsupported" }
  | { status: "failed"; error: string; response?: string; message: string }

// Plain Accept / Decline MCP form elicitation (no fields). Grants ONLY when r.action === "accept".
export async function elicitConfirm(
  server: Server | undefined,
  message: string,
  yesLabel: string,
): Promise<ElicitConfirmResult> {
  if (!server || !server.getClientCapabilities()?.elicitation?.form) return { status: "unsupported" }

  // The form has only Accept and Decline, so the message needs no legend for them.
  void yesLabel
  const fullMessage = message
  let r: Awaited<ReturnType<Server["elicitInput"]>>
  try {
    r = await server.elicitInput(
      {
        message: fullMessage,
        requestedSchema: {
          type: "object",
          properties: {},
        },
      },
      { timeout: ELICIT_TIMEOUT_MS },
    )
  } catch (e) {
    return { status: "failed", error: e instanceof Error ? e.message : String(e), message: fullMessage }
  }

  if (r && r.action === "accept") return { status: "accepted", message: fullMessage }
  if (r && (r.action === "decline" || r.action === "cancel")) {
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

export async function elicitGrant(
  server: Server | undefined,
  db: Database,
  session: string,
  a: ElicitGrantArgs,
): Promise<ElicitGrantResult> {
  // Check capability before reading the request so unsupported clients make no extra db/git lookups.
  if (!server || !server.getClientCapabilities()?.elicitation?.form) return { status: "unsupported" }

  if (!a.request_id || typeof a.request_id !== "string") return { status: "invalid", message: "missing request_id" }
  const req = db
    .query("select id, sha, digest, state from requests where id = ?")
    .get(a.request_id) as { id: string; sha: string; digest: string; state: string } | null
  if (!req) return { status: "invalid", message: `unknown request: ${a.request_id}` }
  if (req.state !== "open") return { status: "invalid", message: `request is ${req.state}` }

  const repoDir = getMeta(db, `request_repo:${req.id}`) ?? a.cwd ?? process.cwd()
  const rawSubject = commitSubject(repoDir, req.sha).replace(/\s+/g, " ").replace(/"/g, "'").slice(0, 120).trim()
  const subject = rawSubject.endsWith("?") ? rawSubject.slice(0, -1) : rawSubject
  const sha8 = req.sha.slice(0, 8)
  const digest8 = req.digest.slice(0, 8)
  const target = `harness-apply ${req.id}`
  const baseMessage = `Apply harness change ${sha8} (digest ${digest8}): ${subject}?\n\nOne-time grant, valid 2 min, to apply harness change ${sha8} (digest ${digest8}).`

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

  const latest = db.query("select state from requests where id = ?").get(req.id) as { state: string } | null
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
    { kind: "harness", requestId: req.id, target, message: res.message },
  )
  if (cmd.kind === "grant") return { status: "granted" }
  const error = "grant was not recorded"
  record(db, session, "elicit.failed", error, { action: "harness-apply", target, message: res.message })
  return { status: "unanswered", error }
}
