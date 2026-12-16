import { DurableObject } from "cloudflare:workers"
import { validateBatch, type SyncBatch } from "../../src/sync/protocol.ts"
import { archiveGroups, type ArchiveRow } from "./archive.ts"

export interface Env {
  LEDGER: DurableObjectNamespace
  SYNC_TOKENS?: string
  READ_TOKENS?: string
  ARCHIVE?: R2Bucket
  ARCHIVE_MAX_ROWS?: string
}

class ConflictError extends Error {}

export interface HistoryFilters {
  limit?: number
  machine_id?: string
  event?: string
  before?: number
}

export class LedgerDO extends DurableObject<Env> {
  private sql: SqlStorage

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    ctx.blockConcurrencyWhile(async () => this.init())
  }

  private init(): void {
    this.sql.exec(`
      CREATE TABLE IF NOT EXISTS streams (
        machine_id  TEXT NOT NULL,
        stream_id   TEXT NOT NULL,
        last_seq    INTEGER,
        last_hash   TEXT,
        chain_anchor TEXT,
        last_seen   INTEGER NOT NULL,
        PRIMARY KEY (machine_id, stream_id)
      );
      CREATE TABLE IF NOT EXISTS journal (
        machine_id   TEXT NOT NULL,
        stream_id    TEXT NOT NULL,
        local_seq    INTEGER NOT NULL,
        session_id   TEXT,
        turn         INTEGER,
        time         INTEGER NOT NULL,
        event        TEXT NOT NULL,
        rule_id      TEXT,
        outcome      TEXT,
        reason       TEXT,
        prompt_text  TEXT,
        args_hash    TEXT,
        output_hash  TEXT,
        data_json    TEXT,
        prev_hash    TEXT NOT NULL,
        row_hash     TEXT NOT NULL,
        received_at  INTEGER NOT NULL,
        PRIMARY KEY (machine_id, row_hash),
        UNIQUE (machine_id, stream_id, local_seq)
      );
      CREATE INDEX IF NOT EXISTS journal_time ON journal(time);
      CREATE INDEX IF NOT EXISTS journal_session ON journal(machine_id, session_id);
      CREATE INDEX IF NOT EXISTS journal_event ON journal(event);
      CREATE INDEX IF NOT EXISTS journal_stream_seq ON journal(machine_id, stream_id, local_seq);
      CREATE TABLE IF NOT EXISTS state_rows (
        machine_id  TEXT NOT NULL,
        table_name  TEXT NOT NULL,
        row_key     TEXT NOT NULL,
        op_seq      INTEGER NOT NULL,
        deleted     INTEGER NOT NULL DEFAULT 0,
        row_json    TEXT,
        updated_at  INTEGER NOT NULL,
        PRIMARY KEY (machine_id, table_name, row_key)
      );
      CREATE INDEX IF NOT EXISTS state_rows_table ON state_rows(table_name, deleted);
      CREATE TABLE IF NOT EXISTS meta (
        key   TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `)
  }

  private metaMap(): Map<string, string> {
    const rows = this.sql.exec("SELECT key, value FROM meta").toArray() as Array<{ key: string; value: string }>
    return new Map(rows.map((r) => [r.key, r.value]))
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec(
      "INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      key,
      value,
    )
  }

  // Keep the hot journal under ARCHIVE_MAX_ROWS. Old rows go to R2 as JSONL before deletion.
  // The object key is deterministic per stream and seq range, so a retry overwrites the same object.
  private async maybeArchive(): Promise<void> {
    const max = Number(this.env.ARCHIVE_MAX_ROWS ?? "500000")
    if (!this.env.ARCHIVE || !Number.isFinite(max) || max <= 0) return
    const total = Number((this.sql.exec("SELECT count(*) AS n FROM journal").toArray()[0] as { n: number }).n)
    if (total <= max) return
    const take = Math.max(1, Math.min(5000, total - max))
    const rows = this.sql
      .exec(
        `SELECT machine_id, stream_id, local_seq, session_id, turn, time, event, rule_id, outcome, reason,
           prompt_text, args_hash, output_hash, data_json, prev_hash, row_hash, received_at
         FROM journal ORDER BY time ASC, local_seq ASC LIMIT ?`,
        take,
      )
      .toArray() as unknown as ArchiveRow[]
    if (!rows.length) return
    const groups = archiveGroups(rows)
    for (const g of groups) {
      await this.env.ARCHIVE.put(g.key, g.jsonl, { httpMetadata: { contentType: "application/x-ndjson" } })
    }
    const archivedBefore = Number(this.metaMap().get("archived_rows") ?? "0")
    const lastKey = groups[groups.length - 1]!.key
    this.ctx.storage.transactionSync(() => {
      for (const r of rows) {
        this.sql.exec("DELETE FROM journal WHERE machine_id = ? AND row_hash = ?", r.machine_id, r.row_hash)
      }
      this.setMeta("archived_rows", String(archivedBefore + rows.length))
      this.setMeta("last_archive_key", lastKey)
      this.setMeta("archive_error", "")
    })
  }

  async ingest(machineId: string, raw: unknown): Promise<{ status: number; body: unknown }> {
    const err = validateBatch(raw)
    if (err) return { status: 400, body: { error: err } }
    const batch = raw as SyncBatch
    try {
      const result = this.ctx.storage.transactionSync(() => {
        const now = Date.now()
        let ackSeq = 0
        let accepted = 0
        let duplicates = 0
        let stateAccepted = 0
        let stateIgnored = 0
        const stream = this.sql
          .exec("SELECT last_seq, last_hash, chain_anchor FROM streams WHERE machine_id = ? AND stream_id = ?", machineId, batch.stream_id)
          .toArray()[0] as { last_seq: number | null; last_hash: string | null; chain_anchor: string | null } | undefined
        let lastSeq: number | null = stream?.last_seq ?? null
        let lastHash: string | null = stream?.last_hash ?? null
        let anchor: string | null = stream?.chain_anchor ?? null
        let previousBatchSeq = -Infinity

        for (const row of batch.journal) {
          if (row.seq <= previousBatchSeq) throw new ConflictError("journal seq is not strictly increasing")
          previousBatchSeq = row.seq
          ackSeq = Math.max(ackSeq, row.outbox_seq)
          const existing = this.sql
            .exec("SELECT row_hash FROM journal WHERE machine_id = ? AND stream_id = ? AND local_seq = ?", machineId, batch.stream_id, row.seq)
            .toArray()[0] as { row_hash: string } | undefined
          if (existing) {
            if (existing.row_hash !== row.row_hash) throw new ConflictError(`journal fork at seq ${row.seq}`)
            duplicates++
            continue
          }
          if (lastSeq !== null) {
            if (row.seq !== lastSeq + 1) throw new ConflictError(`journal gap: expected seq ${lastSeq + 1}, got ${row.seq}`)
            if (row.prev_hash !== lastHash) throw new ConflictError(`journal fork: prev_hash mismatch at seq ${row.seq}`)
          } else {
            anchor = row.prev_hash
          }
          this.sql.exec(
            `INSERT INTO journal(machine_id, stream_id, local_seq, session_id, turn, time, event, rule_id, outcome, reason,
               prompt_text, args_hash, output_hash, data_json, prev_hash, row_hash, received_at)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            machineId,
            batch.stream_id,
            row.seq,
            row.session_id,
            row.turn,
            row.time,
            row.event,
            row.rule_id,
            row.outcome,
            row.reason,
            row.prompt_text,
            row.args_hash,
            row.output_hash,
            row.data_json,
            row.prev_hash,
            row.row_hash,
            now,
          )
          accepted++
          lastSeq = row.seq
          lastHash = row.row_hash
        }

        if (batch.journal.length) {
          this.sql.exec(
            `INSERT INTO streams(machine_id, stream_id, last_seq, last_hash, chain_anchor, last_seen)
             VALUES (?, ?, ?, ?, ?, ?)
             ON CONFLICT(machine_id, stream_id) DO UPDATE SET
               last_seq = excluded.last_seq, last_hash = excluded.last_hash, last_seen = excluded.last_seen`,
            machineId,
            batch.stream_id,
            lastSeq,
            lastHash,
            anchor,
            now,
          )
        }

        for (const op of batch.state) {
          ackSeq = Math.max(ackSeq, op.outbox_seq)
          const existing = this.sql
            .exec("SELECT op_seq FROM state_rows WHERE machine_id = ? AND table_name = ? AND row_key = ?", machineId, op.table, op.key)
            .toArray()[0] as { op_seq: number } | undefined
          if (existing && Number(existing.op_seq) >= op.outbox_seq) {
            stateIgnored++
            continue
          }
          const rowJson = op.op === "upsert" && op.row ? JSON.stringify(op.row) : null
          this.sql.exec(
            `INSERT INTO state_rows(machine_id, table_name, row_key, op_seq, deleted, row_json, updated_at)
             VALUES (?, ?, ?, ?, ?, ?, ?)
             ON CONFLICT(machine_id, table_name, row_key) DO UPDATE SET
               op_seq = excluded.op_seq, deleted = excluded.deleted, row_json = excluded.row_json, updated_at = excluded.updated_at`,
            machineId,
            op.table,
            op.key,
            op.outbox_seq,
            op.op === "delete" ? 1 : 0,
            rowJson,
            now,
          )
          stateAccepted++
        }

        return {
          ok: true as const,
          ack_seq: ackSeq,
          journal_accepted: accepted,
          journal_duplicates: duplicates,
          state_accepted: stateAccepted,
          state_ignored: stateIgnored,
        }
      })
      try {
        await this.maybeArchive()
      } catch (e) {
        try {
          this.setMeta("archive_error", e instanceof Error ? e.message : String(e))
        } catch {}
      }
      return { status: 200, body: result }
    } catch (e) {
      if (e instanceof ConflictError) return { status: 409, body: { error: e.message } }
      throw e
    }
  }

  async status(): Promise<{ status: number; body: unknown }> {
    const streams = this.sql
      .exec("SELECT machine_id, stream_id, last_seq, last_seen FROM streams ORDER BY last_seen DESC")
      .toArray()
    const journal = this.sql.exec("SELECT count(*) AS n FROM journal").toArray()[0] as { n: number }
    const state = this.sql.exec("SELECT count(*) AS n FROM state_rows WHERE deleted = 0").toArray()[0] as { n: number }
    const m = this.metaMap()
    const archiveError = m.get("archive_error")
    return {
      status: 200,
      body: {
        ok: true,
        streams,
        journal_rows: Number(journal.n),
        state_rows: Number(state.n),
        archived_rows: Number(m.get("archived_rows") ?? "0"),
        ...(m.get("last_archive_key") ? { last_archive_key: m.get("last_archive_key") } : {}),
        ...(archiveError ? { archive_error: archiveError } : {}),
      },
    }
  }

  async history(filters: HistoryFilters): Promise<{ status: number; body: unknown }> {
    const limit = filters.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { status: 400, body: { error: "limit must be 1 to 200" } }
    const where: string[] = []
    const params: Array<string | number> = []
    if (filters.machine_id) {
      if (filters.machine_id.length > 128) return { status: 400, body: { error: "machine_id is too long" } }
      where.push("machine_id = ?")
      params.push(filters.machine_id)
    }
    if (filters.event) {
      if (filters.event.length > 200) return { status: 400, body: { error: "event is too long" } }
      where.push("event = ?")
      params.push(filters.event)
    }
    if (filters.before !== undefined) {
      if (!Number.isSafeInteger(filters.before) || filters.before <= 0) return { status: 400, body: { error: "before must be a Unix ms timestamp" } }
      where.push("time < ?")
      params.push(filters.before)
    }
    const sql = `SELECT machine_id, stream_id, local_seq, session_id, turn, time, event, rule_id, outcome, reason,
      prompt_text, data_json, row_hash
      FROM journal ${where.length ? "WHERE " + where.join(" AND ") : ""}
      ORDER BY time DESC, local_seq DESC LIMIT ?`
    params.push(limit)
    const rows = this.sql.exec(sql, ...params).toArray()
    const last = rows[rows.length - 1] as { time?: number } | undefined
    return { status: 200, body: { ok: true, rows, next_before: last?.time ?? null } }
  }
}
