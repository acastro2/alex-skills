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

type ManifestRow = {
  machine_id: string
  stream_id: string
  first_seq: number
  last_seq: number
  first_time: number
  last_time: number
  row_count: number
  key: string
  last_hash: string
}

export class LedgerDO extends DurableObject<Env> {
  private sql: SqlStorage
  private lock: Promise<unknown> = Promise.resolve()

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env)
    this.sql = ctx.storage.sql
    ctx.blockConcurrencyWhile(async () => {
      try {
        this.ensureTables()
      } catch {
        // Free-tier row-write exhaustion can block DDL. Existing tables still serve reads.
      }
    })
  }

  private hasTable(name: string): boolean {
    return Boolean(this.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", name).toArray()[0])
  }

  private hasIndex(name: string): boolean {
    return Boolean(this.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'index' AND name = ?", name).toArray()[0])
  }

  private ensureTables(): void {
    if (!this.hasTable("streams")) {
      this.sql.exec(`
        CREATE TABLE streams (
          machine_id   TEXT NOT NULL,
          stream_id    TEXT NOT NULL,
          last_seq     INTEGER,
          last_hash    TEXT,
          chain_anchor TEXT,
          last_seen    INTEGER NOT NULL,
          PRIMARY KEY (machine_id, stream_id)
        )
      `)
    }
    if (!this.hasTable("journal")) {
      this.sql.exec(`
        CREATE TABLE journal (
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
        )
      `)
    }
    if (!this.hasIndex("journal_time")) this.sql.exec("CREATE INDEX journal_time ON journal(time)")
    if (!this.hasIndex("journal_session")) this.sql.exec("CREATE INDEX journal_session ON journal(machine_id, session_id)")
    if (!this.hasIndex("journal_event")) this.sql.exec("CREATE INDEX journal_event ON journal(event)")
    if (!this.hasIndex("journal_stream_seq")) this.sql.exec("CREATE INDEX journal_stream_seq ON journal(machine_id, stream_id, local_seq)")
    if (!this.hasTable("journal_batches")) {
      this.sql.exec(`
        CREATE TABLE journal_batches (
          machine_id  TEXT NOT NULL,
          stream_id   TEXT NOT NULL,
          first_seq   INTEGER NOT NULL,
          last_seq    INTEGER NOT NULL,
          first_time  INTEGER NOT NULL,
          last_time   INTEGER NOT NULL,
          row_count   INTEGER NOT NULL,
          key         TEXT NOT NULL,
          last_hash   TEXT NOT NULL,
          received_at INTEGER NOT NULL,
          PRIMARY KEY (machine_id, stream_id, first_seq)
        )
      `)
    }
    if (!this.hasIndex("journal_batches_time")) this.sql.exec("CREATE INDEX journal_batches_time ON journal_batches(last_time)")
    if (!this.hasTable("state_rows")) {
      this.sql.exec(`
        CREATE TABLE state_rows (
          machine_id  TEXT NOT NULL,
          table_name  TEXT NOT NULL,
          row_key     TEXT NOT NULL,
          op_seq      INTEGER NOT NULL,
          deleted     INTEGER NOT NULL DEFAULT 0,
          row_json    TEXT,
          updated_at  INTEGER NOT NULL,
          PRIMARY KEY (machine_id, table_name, row_key)
        )
      `)
    }
    if (!this.hasIndex("state_rows_table")) this.sql.exec("CREATE INDEX state_rows_table ON state_rows(table_name, deleted)")
    if (!this.hasTable("meta")) this.sql.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)")
  }

  private metaMap(): Map<string, string> {
    if (!this.hasTable("meta")) return new Map()
    const rows = this.sql.exec("SELECT key, value FROM meta").toArray() as Array<{ key: string; value: string }>
    return new Map(rows.map((r) => [r.key, r.value]))
  }

  private setMeta(key: string, value: string): void {
    this.sql.exec("INSERT INTO meta(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value", key, value)
  }

  // Legacy journal rows in DO SQLite roll to R2 when the table passes ARCHIVE_MAX_ROWS.
  // New journal batches already live in R2 as JSONL objects, so they never add DO row writes.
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
      for (const g of groups) {
        const last = g.rows[g.rows.length - 1]!
        this.sql.exec(
          `INSERT OR IGNORE INTO journal_batches(machine_id, stream_id, first_seq, last_seq, first_time, last_time, row_count, key, last_hash, received_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          last.machine_id,
          g.stream_id,
          g.first_seq,
          g.last_seq,
          g.rows[0]!.time,
          last.time,
          g.rows.length,
          g.key,
          last.row_hash,
          Date.now(),
        )
      }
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
    const run = this.lock.then(() => this.doIngest(machineId, raw as SyncBatch))
    this.lock = run.catch(() => {})
    return run
  }

  private async doIngest(machineId: string, batch: SyncBatch): Promise<{ status: number; body: unknown }> {
    try {
      this.ensureTables()
    } catch (e) {
      return { status: 503, body: { error: e instanceof Error ? e.message : String(e) } }
    }
    try {
      const now = Date.now()
      let lastSeq: number | null = null
      let lastHash: string | null = null
      let anchor: string | null = null
      let firstSeq = 0
      let lastSeqIncoming = 0
      let firstTime = 0
      let lastTime = 0
      let duplicateBatch = false
      let manifest: ManifestRow | null = null
      let objectKey = ""
      let jsonl = ""

      if (batch.journal.length) {
        const stream = this.sql
          .exec("SELECT last_seq, last_hash, chain_anchor FROM streams WHERE machine_id = ? AND stream_id = ?", machineId, batch.stream_id)
          .toArray()[0] as { last_seq: number | null; last_hash: string | null; chain_anchor: string | null } | undefined
        lastSeq = stream?.last_seq ?? null
        lastHash = stream?.last_hash ?? null
        anchor = stream?.chain_anchor ?? null
        firstSeq = batch.journal[0]!.seq
        lastSeqIncoming = batch.journal[batch.journal.length - 1]!.seq
        firstTime = batch.journal[0]!.time
        lastTime = batch.journal[batch.journal.length - 1]!.time

        const existing = this.sql
          .exec(
            "SELECT machine_id, stream_id, first_seq, last_seq, first_time, last_time, row_count, key, last_hash FROM journal_batches WHERE machine_id = ? AND stream_id = ? AND first_seq = ?",
            machineId,
            batch.stream_id,
            firstSeq,
          )
          .toArray()[0] as ManifestRow | undefined
        if (existing) {
          if (existing.last_seq === lastSeqIncoming && existing.last_hash === batch.journal[batch.journal.length - 1]!.row_hash) {
            duplicateBatch = true
            manifest = existing
          } else {
            throw new ConflictError(`journal fork at seq ${firstSeq}`)
          }
        } else {
          let expectedSeq = lastSeq === null ? firstSeq : lastSeq + 1
          let expectedPrev = lastHash
          if (firstSeq !== expectedSeq) throw new ConflictError(`journal gap: expected seq ${expectedSeq}, got ${firstSeq}`)
          for (const row of batch.journal) {
            if (row.seq !== expectedSeq) throw new ConflictError(`journal gap or order: expected seq ${expectedSeq}, got ${row.seq}`)
            if (expectedPrev !== null && row.prev_hash !== expectedPrev) {
              throw new ConflictError(`journal fork: prev_hash mismatch at seq ${row.seq}`)
            }
            expectedPrev = row.row_hash
            expectedSeq++
          }
          if (lastSeq === null) anchor = batch.journal[0]!.prev_hash
          objectKey = `journal/${batch.stream_id}/${firstSeq}-${lastSeqIncoming}.jsonl`
          const rows: ArchiveRow[] = batch.journal.map((r) => ({
            machine_id: machineId,
            stream_id: batch.stream_id,
            local_seq: r.seq,
            session_id: r.session_id,
            turn: r.turn,
            time: r.time,
            event: r.event,
            rule_id: r.rule_id,
            outcome: r.outcome,
            reason: r.reason,
            prompt_text: r.prompt_text,
            args_hash: r.args_hash,
            output_hash: r.output_hash,
            data_json: r.data_json,
            prev_hash: r.prev_hash,
            row_hash: r.row_hash,
            received_at: now,
          }))
          jsonl = rows.map((r) => JSON.stringify(r)).join("\n") + "\n"
          if (!this.env.ARCHIVE) return { status: 503, body: { error: "R2 archive binding is missing" } }
          await this.env.ARCHIVE.put(objectKey, jsonl, { httpMetadata: { contentType: "application/x-ndjson" } })
        }
      }

      const result = this.ctx.storage.transactionSync(() => {
        let ackSeq = 0
        let accepted = 0
        let duplicates = 0
        let stateAccepted = 0
        let stateIgnored = 0
        for (const r of batch.journal) ackSeq = Math.max(ackSeq, r.outbox_seq)
        for (const op of batch.state) ackSeq = Math.max(ackSeq, op.outbox_seq)

        if (batch.journal.length) {
          if (duplicateBatch) {
            duplicates = batch.journal.length
          } else {
            const lastRow = batch.journal[batch.journal.length - 1]!
            this.sql.exec(
              `INSERT INTO journal_batches(machine_id, stream_id, first_seq, last_seq, first_time, last_time, row_count, key, last_hash, received_at)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
              machineId,
              batch.stream_id,
              firstSeq,
              lastSeqIncoming,
              firstTime,
              lastTime,
              batch.journal.length,
              objectKey,
              lastRow.row_hash,
              now,
            )
            this.sql.exec(
              `INSERT INTO streams(machine_id, stream_id, last_seq, last_hash, chain_anchor, last_seen)
               VALUES (?, ?, ?, ?, ?, ?)
               ON CONFLICT(machine_id, stream_id) DO UPDATE SET
                 last_seq = excluded.last_seq, last_hash = excluded.last_hash, last_seen = excluded.last_seen`,
              machineId,
              batch.stream_id,
              lastSeqIncoming,
              lastRow.row_hash,
              anchor,
              now,
            )
            accepted = batch.journal.length
          }
          void manifest
        }

        for (const op of batch.state) {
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
      return { status: 503, body: { error: e instanceof Error ? e.message : String(e) } }
    }
  }

  async status(): Promise<{ status: number; body: unknown }> {
    try {
      const streams = this.hasTable("streams")
        ? this.sql.exec("SELECT machine_id, stream_id, last_seq, last_seen FROM streams ORDER BY last_seen DESC").toArray()
        : []
      const legacy = this.hasTable("journal")
        ? Number((this.sql.exec("SELECT count(*) AS n FROM journal").toArray()[0] as { n: number }).n)
        : 0
      const batches = this.hasTable("journal_batches")
        ? (this.sql.exec("SELECT count(*) AS n, coalesce(sum(row_count), 0) AS rows FROM journal_batches").toArray()[0] as { n: number; rows: number })
        : { n: 0, rows: 0 }
      const state = this.hasTable("state_rows")
        ? Number((this.sql.exec("SELECT count(*) AS n FROM state_rows WHERE deleted = 0").toArray()[0] as { n: number }).n)
        : 0
      const m = this.metaMap()
      const archiveError = m.get("archive_error")
      return {
        status: 200,
        body: {
          ok: true,
          streams,
          journal_rows: legacy + Number(batches.rows),
          legacy_journal_rows: legacy,
          batched_journal_rows: Number(batches.rows),
          journal_batches: Number(batches.n),
          state_rows: state,
          archived_rows: Number(m.get("archived_rows") ?? "0"),
          ...(m.get("last_archive_key") ? { last_archive_key: m.get("last_archive_key") } : {}),
          ...(archiveError ? { archive_error: archiveError } : {}),
        },
      }
    } catch (e) {
      return { status: 503, body: { error: e instanceof Error ? e.message : String(e) } }
    }
  }

  async history(filters: HistoryFilters): Promise<{ status: number; body: unknown }> {
    const limit = filters.limit ?? 50
    if (!Number.isInteger(limit) || limit < 1 || limit > 200) return { status: 400, body: { error: "limit must be 1 to 200" } }
    if (filters.machine_id && filters.machine_id.length > 128) return { status: 400, body: { error: "machine_id is too long" } }
    if (filters.event && filters.event.length > 200) return { status: 400, body: { error: "event is too long" } }
    if (filters.before !== undefined && (!Number.isSafeInteger(filters.before) || filters.before <= 0)) {
      return { status: 400, body: { error: "before must be a Unix ms timestamp" } }
    }
    try {
      type Row = {
        machine_id: string
        stream_id: string
        local_seq: number
        session_id: string | null
        turn: number | null
        time: number
        event: string
        rule_id: string | null
        outcome: string | null
        reason: string | null
        prompt_text: string | null
        data_json: string | null
        row_hash: string
      }
      const rows: Row[] = []
      if (this.hasTable("journal")) {
        const where: string[] = []
        const params: Array<string | number> = []
        if (filters.machine_id) {
          where.push("machine_id = ?")
          params.push(filters.machine_id)
        }
        if (filters.event) {
          where.push("event = ?")
          params.push(filters.event)
        }
        if (filters.before !== undefined) {
          where.push("time < ?")
          params.push(filters.before)
        }
        const sql = `SELECT machine_id, stream_id, local_seq, session_id, turn, time, event, rule_id, outcome, reason,
          prompt_text, data_json, row_hash
          FROM journal ${where.length ? "WHERE " + where.join(" AND ") : ""}
          ORDER BY time DESC, local_seq DESC LIMIT ?`
        params.push(limit)
        for (const r of this.sql.exec(sql, ...params).toArray()) rows.push(r as unknown as Row)
      }
      if (this.env.ARCHIVE && this.hasTable("journal_batches")) {
        const where: string[] = []
        const params: Array<string | number> = []
        if (filters.machine_id) {
          where.push("machine_id = ?")
          params.push(filters.machine_id)
        }
        if (filters.before !== undefined) {
          where.push("first_time < ?")
          params.push(filters.before)
        }
        const manifests = this.sql
          .exec(
            `SELECT machine_id, stream_id, first_seq, last_seq, first_time, last_time, row_count, key, last_hash
             FROM journal_batches ${where.length ? "WHERE " + where.join(" AND ") : ""}
             ORDER BY last_time DESC`,
            ...params,
          )
          .toArray() as unknown as ManifestRow[]
        let fromBatches = 0
        for (const m of manifests) {
          if (fromBatches >= limit) break
          const obj = await this.env.ARCHIVE.get(m.key)
          if (!obj) continue
          const text = await obj.text()
          for (const line of text.split("\n")) {
            if (!line) continue
            let r: ArchiveRow
            try {
              r = JSON.parse(line) as ArchiveRow
            } catch {
              continue
            }
            if (filters.machine_id && r.machine_id !== filters.machine_id) continue
            if (filters.event && r.event !== filters.event) continue
            if (filters.before !== undefined && r.time >= filters.before) continue
            rows.push({
              machine_id: r.machine_id,
              stream_id: r.stream_id,
              local_seq: r.local_seq,
              session_id: r.session_id,
              turn: r.turn,
              time: r.time,
              event: r.event,
              rule_id: r.rule_id,
              outcome: r.outcome,
              reason: r.reason,
              prompt_text: r.prompt_text,
              data_json: r.data_json,
              row_hash: r.row_hash,
            })
            fromBatches++
            if (fromBatches >= limit) break
          }
        }
      }
      rows.sort((a, b) => b.time - a.time || b.local_seq - a.local_seq)
      const out = rows.slice(0, limit)
      const last = out[out.length - 1]
      return { status: 200, body: { ok: true, rows: out, next_before: last?.time ?? null } }
    } catch (e) {
      return { status: 503, body: { error: e instanceof Error ? e.message : String(e) } }
    }
  }
}
