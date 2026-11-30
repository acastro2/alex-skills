// Per-session resource cap (cgroup v2). Alex 2026-11-30: one agent's test run must not take the machine.
// Each agent session's process tree lands in <user manager>/harness-<agent pid>/ with 2 cores, 6 GiB and
// 512 pids. Children inherit, so one move at the tree root is enough. Best effort: a guard never fails a
// tool call because cgroups are unavailable.
import type { Database } from "bun:sqlite"
import { mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { getMeta, setMeta } from "../ledger/db.ts"
import { append } from "../ledger/journal.ts"

export const CPU_MAX = "200000 100000" // 200 ms of CPU per 100 ms period = 2 cores
export const MEMORY_MAX = String(6 * 1024 ** 3) // 6 GiB
export const PIDS_MAX = "512"

const agentKey = (session: string) => `agent_pid:${session}`
const NOTICE = "cgroup.notice"
const AGENT = /^(claude|opencode)$/

function commOf(pid: number): string {
  try {
    return readFileSync(`/proc/${pid}/comm`, "utf8").trim()
  } catch {
    return ""
  }
}

// The user manager cgroup: the `user@<uid>.service` ancestor of this process. HARNESS_CGROUP_ROOT overrides it
// (tests, and a host whose manager lives elsewhere). Null when the host has no cgroup v2 user manager.
export function cgroupRoot(): string | null {
  const over = process.env.HARNESS_CGROUP_ROOT
  if (over) return over
  try {
    const line = readFileSync("/proc/self/cgroup", "utf8").split("\n").find((l) => l.startsWith("0::"))
    if (!line) return null
    const parts = line.slice(3).split("/").filter(Boolean)
    const i = parts.findIndex((p) => /^user@\d+\.service$/.test(p))
    return i < 0 ? null : join("/sys/fs/cgroup", ...parts.slice(0, i + 1))
  } catch {
    return null
  }
}

// The agent process of the running hook: HARNESS_AGENT_PID, else the parent when it is claude or opencode, else
// this process when the OpenCode plugin runs inside the server. 0 means unknown.
export function agentPidOfHook(): number {
  const env = Number(process.env.HARNESS_AGENT_PID)
  if (Number.isInteger(env) && env > 1) return env
  if (AGENT.test(commOf(process.pid))) return process.pid
  return process.ppid > 1 && AGENT.test(commOf(process.ppid)) ? process.ppid : 0
}

export function setAgentPid(db: Database, session: string, pid: number): void {
  if (Number.isInteger(pid) && pid > 1) setMeta(db, agentKey(session), String(pid))
}

export function getAgentPid(db: Database, session: string): number {
  const n = Number(getMeta(db, agentKey(session)))
  return Number.isInteger(n) && n > 1 ? n : 0
}

// Record this hook's agent for its session: once per prompt, one /proc read.
export function rememberAgentPid(db: Database, session: string): number {
  const pid = agentPidOfHook()
  if (pid > 1) setAgentPid(db, session, pid)
  return pid
}

export const isCapped = (pid: number): boolean => {
  try {
    return new RegExp(`/harness-${pid}(/|$)`).test(readFileSync(`/proc/${pid}/cgroup`, "utf8"))
  } catch {
    return false
  }
}

export const isAlive = (pid: number): boolean => {
  if (!Number.isInteger(pid) || pid <= 1) return false
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

// Move one tree root into its capped group. Idempotent: the same folder is reused.
export function capSession(pid: number, root = cgroupRoot()): { ok: boolean; dir?: string; reason?: string } {
  if (!Number.isInteger(pid) || pid <= 1) return { ok: false, reason: "bad pid" }
  if (!root) return { ok: false, reason: "no cgroup v2 user manager" }
  if (isCapped(pid)) return { ok: true }
  const dir = join(root, `harness-${pid}`)
  try {
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "cpu.max"), CPU_MAX)
    writeFileSync(join(dir, "memory.max"), MEMORY_MAX)
    writeFileSync(join(dir, "pids.max"), PIDS_MAX)
    writeFileSync(join(dir, "cgroup.procs"), String(pid))
    return { ok: true, dir }
  } catch (e: any) {
    return { ok: false, dir, reason: String(e?.message ?? e).slice(0, 200) }
  }
}

function noticeOnce(db: Database, text: string): void {
  if (getMeta(db, NOTICE) === text) return
  setMeta(db, NOTICE, text)
  try {
    append(db, { session_id: null, event: "cgroup.failed", reason: text })
  } catch {}
}

// Cap every live session whose agent pid is known and alive. Cheap once capped: one /proc read each.
// Never throws: a failure is journaled and the tick moves on.
export function capSessions(db: Database): number {
  try {
    const root = cgroupRoot()
    if (!root) {
      noticeOnce(db, "no cgroup v2 user manager; sessions are not capped")
      return 0
    }
    const rows = db.query("select id from sessions where ended_at is null").all() as { id: string }[]
    const pids = new Set<number>()
    for (const r of rows) {
      const pid = getAgentPid(db, r.id)
      if (pid > 1) pids.add(pid)
    }
    let capped = 0
    for (const pid of pids) {
      if (pid === process.pid || isCapped(pid) || !isAlive(pid)) continue
      const r = capSession(pid, root)
      if (r.ok) capped++
      else append(db, { session_id: null, event: "cgroup.failed", reason: r.reason, data: { pid, dir: r.dir } })
    }
    return capped
  } catch (e: any) {
    try {
      append(db, { session_id: null, event: "cgroup.failed", reason: String(e?.message ?? e).slice(0, 300) })
    } catch {}
    return 0
  }
}
