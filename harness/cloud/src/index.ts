import { authorizeMachine, authorizeRead } from "./auth.ts"
import { SYNC_MAX_BODY_BYTES, validateBatch } from "../../src/sync/protocol.ts"
import type { Env } from "./ledger-do.ts"

export { LedgerDO } from "./ledger-do.ts"

const json = (body: unknown, status = 200): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json; charset=utf-8" } })

export default {
  async fetch(request: Request, env: Env): Promise<Response> {
    const url = new URL(request.url)
    if (url.pathname === "/health") return json({ ok: true })

    const m = /^\/v1\/ledgers\/([a-z0-9_-]{1,64})\/(ingest|status)$/.exec(url.pathname)
    if (!m) return json({ error: "not found" }, 404)
    const [, ledger, action] = m
    const stub = env.LEDGER.get(env.LEDGER.idFromName(ledger))

    if (action === "ingest") {
      if (request.method !== "POST") return json({ error: "method not allowed" }, 405)
      const machineId = await authorizeMachine(request, env.SYNC_TOKENS)
      if (!machineId) return json({ error: "unauthorized" }, 401)
      const text = await request.text()
      if (text.length > SYNC_MAX_BODY_BYTES) return json({ error: "batch too large" }, 413)
      let body: unknown
      try {
        body = JSON.parse(text)
      } catch {
        return json({ error: "body is not valid JSON" }, 400)
      }
      const err = validateBatch(body)
      if (err) return json({ error: err }, 400)
      const out = await stub.ingest(machineId, body)
      return json(out.body, out.status)
    }

    if (request.method !== "GET") return json({ error: "method not allowed" }, 405)
    if (!(await authorizeRead(request, env.READ_TOKENS))) return json({ error: "unauthorized" }, 401)
    const out = await stub.status()
    return json(out.body, out.status)
  },
}
