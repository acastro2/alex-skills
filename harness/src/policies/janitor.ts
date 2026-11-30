// Janitor: a test or build run that takes longer than a minute is killed, and its agent is told.
// Alex 2026-11-30: agents kept leaving vitest and pnpm builds running for minutes and the machine died.
// A process is a target only when it is below a live session's recorded agent process, looks like a test or
// build runner, and has run for more than 60 s. Nothing outside a session's own tree is ever signalled.
import type { Database } from "bun:sqlite"
import { readFileSync } from "node:fs"
import { getMeta } from "../ledger/db.ts"
import { append } from "../ledger/journal.ts"
import { descendants, keptPids, sampleProcesses, selfAndAncestors, type Sample } from "./resources.ts"
import { startTimeMs } from "./processes.ts"

export const MAX_AGE_S = 60 // a test or build run older than this is killed
const ESCALATE_MS = 5_000 // SIGKILL what is still alive this long after SIGTERM
const TELL_MS = 10 * 60_000 // a kill is announced on the next prompt within this window
const CMD_CAP = 200

// Test or build runners. A shell that starts one matches too, because the command line holds the word.
// A test or build RUN, not every use of the tool: `pnpm install`, `npm run dev`, a `vite` dev server and a
// `docker build` are legitimately slow, so they are never matched (Alex, 2026-11-30).
const RUNNERS =
  /\b(vitest|jest|esbuild|webpack|tsc|pytest)\b|node_modules\/\.bin|\bplaywright\s+test\b|\bbun\s+test\b|\bgo\s+test\b|\bcargo\s+(?:test|build)\b|\b(?:pnpm|npm|yarn)\b[^\n]*\b(?:test|build|cover)\b|\bmake\b[^\n]*\b(?:test|build|check)\b/

const cmdline = (pid: number): string => {
  try {
    const parts = readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean)
    if (parts.length) return parts.join(" ").trim()
  } catch {}
  try {
    const r = Bun.spawnSync(["ps", "-ww", "-o", "args=", "-p", String(pid)], { stdout: "pipe", stderr: "ignore" })
    return r.stdout.toString().trim()
  } catch {
    return ""
  }
}

export const isHeavy = (cmd: string): boolean => !!cmd && RUNNERS.test(cmd)

// pid -> live sessions that recorded this pid as their agent root.
function agentRoots(db: Database): Map<number, string[]> {
  const rows = db.query("select id from sessions where ended_at is null").all() as { id: string }[]
  const out = new Map<number, string[]>()
  for (const r of rows) {
    const pid = Number(getMeta(db, `agent_pid:${r.id}`))
    if (!Number.isInteger(pid) || pid <= 1) continue
    out.set(pid, [...(out.get(pid) ?? []), r.id])
  }
  return out
}

const ancestorsOf = (all: Sample[], pid: number): number[] => {
  const by = new Map(all.map((s) => [s.pid, s.ppid]))
  const out: number[] = []
  const seen = new Set([pid])
  for (let p = by.get(pid); p && p > 1 && !seen.has(p); p = by.get(p)) {
    seen.add(p)
    out.push(p)
  }
  return out
}

export interface JanitorOpts {
  all?: Sample[]
  ageS?: (pid: number) => number | null
  cmd?: (pid: number) => string
  signal?: (pid: number, sig: NodeJS.Signals) => void
  escalateMs?: number
}

export interface Victim {
  pid: number
  cmd: string
  age: number
  sessions: string[]
}

// Kill slow test and build runs. Returns what was signalled. Never throws.
export async function janitorTick(db: Database, now: number, opts: JanitorOpts = {}): Promise<{ killed: Victim[] }> {
  const all = opts.all ?? sampleProcesses()
  const cmd = opts.cmd ?? cmdline
  const signal =
    opts.signal ??
    ((pid: number, sig: NodeJS.Signals) => {
      try {
        process.kill(pid, sig)
      } catch {}
    })
  const ageS =
    opts.ageS ??
    ((pid: number) => {
      const start = startTimeMs(pid)
      return start === null ? null : (now - start) / 1000
    })
  const escalateMs = opts.escalateMs ?? ESCALATE_MS

  let roots: Map<number, string[]>
  try {
    roots = agentRoots(db)
  } catch {
    return { killed: [] }
  }
  if (!roots.size) return { killed: [] }

  const skip = selfAndAncestors(all)
  try {
    for (const kept of keptPids(db, all)) skip.add(kept) // a process the agent kept (keep_process) is not a stray run
  } catch {}
  for (const root of roots.keys()) {
    skip.add(root)
    for (const a of ancestorsOf(all, root)) skip.add(a)
  }

  const victims: Victim[] = []
  for (const [root, sessions] of roots) {
    if (root <= 1) continue
    for (const pid of descendants(all, root)) {
      if (pid <= 1 || skip.has(pid)) continue
      const age = ageS(pid)
      if (age === null || age < MAX_AGE_S) continue
      const c = cmd(pid)
      if (!isHeavy(c)) continue
      victims.push({ pid, cmd: c.replace(/\s+/g, " ").slice(0, CMD_CAP), age, sessions })
    }
  }
  if (!victims.length) return { killed: [] }

  const sent: Victim[] = []
  for (const v of victims) {
    const row = {
      session_id: v.sessions.length === 1 ? v.sessions[0]! : null,
      time: now,
      event: "heavy.killed",
      data: { pid: v.pid, age: Math.round(v.age), cmd: v.cmd, signal: "SIGTERM", sessions: v.sessions },
    }
    try {
      append(db, row)
    } catch {
      continue // no journal row, so no signal: a kill must be on record first
    }
    signal(v.pid, "SIGTERM")
    sent.push(v)
  }

  const deadline = Date.now() + escalateMs
  while (sent.some((v) => alive(v.pid)) && Date.now() < deadline) await Bun.sleep(50)
  for (const v of sent) {
    if (!alive(v.pid)) continue
    try {
      append(db, {
        session_id: v.sessions.length === 1 ? v.sessions[0]! : null,
        time: Date.now(),
        event: "heavy.escalated",
        data: { pid: v.pid, cmd: v.cmd, signal: "SIGKILL", sessions: v.sessions },
      })
    } catch {
      continue
    }
    signal(v.pid, "SIGKILL")
  }
  return { killed: sent }
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// The line a session reads on its next prompt: one per kill, once. Null when there is nothing new.
export function killedLine(db: Database, session: string, now: number): string | null {
  try {
    const rows = db
      .query("select seq, session_id, data_json from journal where event = 'heavy.killed' and time > ? order by seq")
      .all(now - TELL_MS) as { seq: number; session_id: string | null; data_json: string }[]
    const told = new Set<number>()
    for (const r of db.query("select data_json from journal where session_id = ? and event = 'heavy.told'").all(session) as {
      data_json: string
    }[]) {
      for (const s of JSON.parse(r.data_json).seqs ?? []) told.add(Number(s))
    }
    const fresh = rows.filter((r) => {
      if (told.has(r.seq)) return false
      const d = JSON.parse(r.data_json)
      return r.session_id === session || (Array.isArray(d.sessions) && d.sessions.includes(session))
    })
    if (!fresh.length) return null
    append(db, { session_id: session, time: now, event: "heavy.told", data: { seqs: fresh.map((r) => r.seq) } })
    const first = JSON.parse(fresh[0]!.data_json) as { cmd: string; age: number }
    const more = fresh.length > 1 ? ` (+${fresh.length - 1} more)` : ""
    return `harness killed your ${first.cmd} after ${Math.round(first.age)} s${more}; tests or builds must finish in 60 s`
  } catch {
    return null
  }
}
