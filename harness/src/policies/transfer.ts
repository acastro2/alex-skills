// Per-session transfer: a frozen source or pending destination refuses prompt and tool calls.
import type { Database } from "bun:sqlite"
import { q1, type Out } from "./util.ts"

export function transferFreeze(db: Database, session: string): Out | null {
  if (!session) return null
  const row = q1<{ transfer_id: string; role: string }>(
    db,
    "select transfer_id, role from transfer_freezes where session_id = ? limit 1",
    session,
  )
  if (!row) return null
  const message =
    row.role === "source"
      ? `Session is frozen by harness transfer ${row.transfer_id} until release. The work moves to the destination VM.`
      : `Session is frozen as a pending destination for harness transfer ${row.transfer_id}. Activate with the release receipt.`
  return {
    decision: { outcome: "deny", message },
    event: "transfer.frozen",
    outcome: "deny",
    reason: message,
    data: { transfer_id: row.transfer_id, role: row.role },
  }
}
