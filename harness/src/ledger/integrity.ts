import type { Database } from "bun:sqlite"
import { recompute } from "../proof/bundle.ts"
import { auditKills, type KillViolation } from "./killaudit.ts"

export interface Integrity {
  ok: boolean
  unmatchedTokens: string[]
  tamperedBundles: string[]
  killViolations: KillViolation[] // a process.killed row outside the session's agent tree (T4)
}

// What verifyChain cannot see: a tokens or bundles row written without its journal row (D70).
export function integrity(db: Database): Integrity {
  const unmatchedTokens = (
    db
      .query(
        `select t.id from tokens t
         where not exists (
           select 1 from journal j
           where j.seq = t.grant_seq and j.event = 'grant' and json_extract(j.data_json, '$.token_id') = t.id
         )
           and not (t.grant_seq is null and exists (select 1 from applies a where a.token_id = t.id))
         order by t.id`,
      )
      .all() as { id: string }[]
  ).map((r) => r.id)
  const tamperedBundles = (db.query("select id from bundles order by id").all() as { id: string }[])
    .map((r) => r.id)
    .filter((id) => !recompute(db, id))
  const killViolations = auditKills(db).violations
  return { ok: unmatchedTokens.length === 0 && tamperedBundles.length === 0 && killViolations.length === 0, unmatchedTokens, tamperedBundles, killViolations }
}
