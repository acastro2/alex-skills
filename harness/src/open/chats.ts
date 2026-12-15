// Open every in-progress OpenCode root chat as its own Rex tab, sorted by harness roster status (waiting first).
// Read-only against both opencode.db and ledger.db.
import { Database } from "bun:sqlite"
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { listAgents, type AgentStatus } from "../mcp/roster.ts"

export type ChatStatus = AgentStatus | "unknown"

export interface ChatRow {
  id: string
  title: string
  status: ChatStatus
  open_question: boolean
  cwd: string
}

export interface OpenChatsOpts {
  hours?: number
  dryRun?: boolean
  selfIds?: string[]
  opencodeDbPath?: string
  now?: number
}

export interface OpenChatsResult {
  rex_session: string | null
  opened: ChatRow[]
  already_open: number
}

const HOUR_MS = 3600_000
const REX_SESSION = "opencode-chats"
const STATUS_RANK: Record<ChatStatus, number> = { waiting: 0, working: 1, idle: 2, off: 3, unknown: 4 }

// Same style as ~/.config/opencode/rex-opencode-tab-label: keep a leading emoji
// (the title agent adds one), then 3 lowercase hyphen words, at most 30 chars.
// "? " marks a chat with an open question. "🔧 Fix flaky CI now" -> "🔧 ? fix-flaky-ci".
// The label never starts with "-", which rex would parse as a flag.
const LEADING_EMOJI = /^(\p{Extended_Pictographic}(?:️|‍\p{Extended_Pictographic}|\p{Emoji_Modifier})*)\s*/u

export function tabLabel(title: string, openQuestion: boolean, id: string): string {
  const t = title.replace(/\s+/g, " ").trim()
  const m = t.match(LEADING_EMOJI)
  const words = (m ? t.slice(m[0].length) : t)
    .normalize("NFKD")
    .replace(/[̀-ͯ]/g, "")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean)
    .slice(0, 3)
  while (words.length > 1 && words.join("-").length > 30) words.pop()
  const short = words.join("-").slice(0, 30) || (m ? "" : id)
  return [m?.[1], openQuestion ? "?" : "", short].filter(Boolean).join(" ")
}

type CandidateRow = { id: string; directory: string | null; title: string | null; time_updated: number }

function isDir(p: string | null | undefined): p is string {
  if (!p) return false
  try {
    return existsSync(p) && statSync(p).isDirectory()
  } catch {
    return false
  }
}

function localOpenSessionIds(): Set<string> {
  const ids = new Set<string>()
  const p = Bun.spawnSync(["ps", "-eo", "args="], { stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) return ids
  const out = p.stdout.toString()
  const re = /(?:^|\s)(?:-s|--session)(?:\s+|=)([^\s'"]+)/g
  for (const m of out.matchAll(re)) {
    if (m[1]) ids.add(m[1])
  }
  return ids
}

// A plain `opencode` TUI does not name its session in its args. The `open-sessions` TUI plugin in
// ~/.config/opencode writes <dir>/<pid>.json = { pid, sessionID }. A killed TUI leaves its file, so keep live pids only.
function presenceSessionIds(dir = join(homedir(), ".cache", "opencode", "open-sessions")): Set<string> {
  const ids = new Set<string>()
  let names: string[]
  try {
    names = readdirSync(dir)
  } catch {
    return ids
  }
  for (const name of names) {
    if (!/^\d+\.json$/.test(name)) continue
    try {
      const d = JSON.parse(readFileSync(join(dir, name), "utf8")) as { pid?: unknown; sessionID?: unknown }
      if (typeof d.pid !== "number" || typeof d.sessionID !== "string") continue
      process.kill(d.pid, 0)
      ids.add(d.sessionID)
    } catch {
      // Unreadable file or dead pid: not open.
    }
  }
  return ids
}

function activeWorktreePath(ledgerDb: Database, sessionId: string): string | null {
  const rows = ledgerDb
    .query("select path from worktrees where session_id = ? and state = 'active' order by created_at desc")
    .all(sessionId) as { path: string | null }[]
  return rows.find((w) => isDir(w.path))?.path ?? null
}

function runRex(args: string[]): string {
  const p = Bun.spawnSync(["rex", ...args], { stdout: "pipe", stderr: "pipe" })
  if (p.exitCode !== 0) {
    const err = p.stderr.toString().trim()
    throw new Error(`rex ${args[0] ?? ""} failed: ${err || `exit ${p.exitCode}`}`)
  }
  return p.stdout.toString()
}

export function openChats(ledgerDb: Database, opts: OpenChatsOpts = {}): OpenChatsResult {
  const hours = opts.hours ?? 24
  if (!Number.isInteger(hours) || hours < 1 || hours > 720) {
    throw new Error("hours must be a whole number between 1 and 720")
  }
  const now = opts.now ?? Date.now()
  const dryRun = opts.dryRun ?? false
  const dbPath = opts.opencodeDbPath ?? (process.env.OPENCODE_DB || join(homedir(), ".local", "share", "opencode", "opencode.db"))
  if (!existsSync(dbPath)) {
    throw new Error(`OpenCode DB not found: ${dbPath}`)
  }

  let candidates: CandidateRow[]
  const ocDb = new Database(dbPath, { readonly: true })
  try {
    candidates = ocDb
      .query(
        `select id, directory, coalesce(title, slug) as title, time_updated
         from session_v2
         where parent_id is null
           and time_archived is null
           and time_updated > ?
         order by time_updated desc`,
      )
      .all(now - hours * HOUR_MS) as CandidateRow[]
  } finally {
    ocDb.close()
  }

  const selfSet = new Set<string>()
  if (process.env.OPENCODE_SESSION_ID) selfSet.add(process.env.OPENCODE_SESSION_ID)
  for (const id of opts.selfIds ?? []) {
    if (id) selfSet.add(id)
  }

  const openIds = localOpenSessionIds()
  for (const id of presenceSessionIds()) openIds.add(id)
  const filtered: CandidateRow[] = []
  let already_open = 0
  for (const c of candidates) {
    if (!c.id) continue
    if (selfSet.has(c.id) || openIds.has(c.id)) {
      already_open++
      continue
    }
    filtered.push(c)
  }

  const roster = listAgents(ledgerDb, { since_hours: hours, include_workers: false, limit: 200 }, now)
  const bySession = new Map(roster.rows.map((r) => [r.session, r]))
  const home = process.env.HOME || homedir()

  const enriched = filtered.map((c) => {
    const r = bySession.get(c.id)
    const status: ChatStatus = r?.status ?? "unknown"
    const open_question = r?.open_question ?? false
    // OpenCode attaches in the session's own directory (a session move updates it); a ledger worktree can be stale.
    const cwd = isDir(c.directory) ? c.directory : (activeWorktreePath(ledgerDb, c.id) ?? home)
    const title = (c.title ?? "").replace(/[\r\n\t]+/g, " ").trim() || c.id
    return {
      row: { id: c.id, title, status, open_question, cwd } satisfies ChatRow,
      time_updated: c.time_updated,
    }
  })

  enriched.sort((a, b) => STATUS_RANK[a.row.status] - STATUS_RANK[b.row.status] || b.time_updated - a.time_updated)
  const opened = enriched.map((e) => e.row)

  if (dryRun || opened.length === 0) {
    return { rex_session: null, opened, already_open }
  }

  if (!Bun.which("rex")) {
    throw new Error("rex is not on PATH; install Rex or run with --dry-run")
  }

  const ls = JSON.parse(runRex(["ls", "--json"])) as { sessions?: { label?: string; session_id?: string }[] }
  let sid = ls.sessions?.find((s) => s.label === REX_SESSION)?.session_id ?? null

  for (const row of opened) {
    const label = tabLabel(row.title, row.open_question, row.id)
    if (!sid) {
      const created = JSON.parse(
        runRex(["new", REX_SESSION, "--window", label, "-c", row.cwd, "--json", "--", "opencode", "-s", row.id, row.cwd]),
      ) as { session_id?: string }
      sid = created.session_id ?? null
      if (!sid) throw new Error("rex new did not return a session_id")
    } else {
      runRex(["window", "new", "-s", sid, label, "-c", row.cwd, "--focus=false", "--", "opencode", "-s", row.id, row.cwd])
    }
  }

  // Show the session in the Rex app if one is connected. Best effort.
  try {
    const p = Bun.spawnSync(["rex", "client", "ls", "--json"], { stdout: "pipe", stderr: "pipe" })
    if (p.exitCode === 0 && sid) {
      const parsed = JSON.parse(p.stdout.toString()) as {
        clients?: { client_id?: string; connection_state?: string; info?: { kind?: string } }[]
      }
      const client = parsed.clients?.find((c) => c.info?.kind === "app" && c.connection_state === "connected")
      if (client?.client_id) {
        Bun.spawnSync(["rex", "-C", client.client_id, "do", "session.select", `session_id=${sid}`], { stdout: "ignore", stderr: "ignore" })
      }
    }
  } catch {
    // Best effort only.
  }

  return { rex_session: sid, opened, already_open }
}
