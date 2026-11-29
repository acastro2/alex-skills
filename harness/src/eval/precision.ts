// Precision measurement (spec harness-slo T2, T2b): how often does each rule fire when it should not?
// Evidence comes from raw sources only: the ledger journal plus the Claude JSONL / OpenCode transcripts.
// Usage (bun src/eval/precision.ts):
//   sample [--total 200] [--seed 1]
//   label  [--requests out.json] [--answers in.json] [--jev cli]     (see labelItems)
//   report
// Files live in $HARNESS_STATE_DIR/precision/ (default ~/.local/state/harness/precision), never in the repo.
import { Database } from "bun:sqlite"
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { homedir } from "node:os"
import { join } from "node:path"
import { scrub } from "../ledger/journal.ts"

// ---------- pure: random, stratify, Wilson, spot-check ----------

export function rng(seed: number): () => number {
  let a = seed >>> 0
  return () => {
    a = (a + 0x6d2b79f5) >>> 0
    let t = a
    t = Math.imul(t ^ (t >>> 15), t | 1)
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61)
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296
  }
}

export function shuffle<T>(xs: T[], rand: () => number): T[] {
  const a = xs.slice()
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(rand() * (i + 1))
    ;[a[i], a[j]] = [a[j]!, a[i]!]
  }
  return a
}

// Every rule gets min(count, 10). The rest of the total goes out in proportion to the rows still left in each rule.
export function allocate(counts: Record<string, number>, total: number, floor = 10): Record<string, number> {
  const ids = Object.keys(counts).sort()
  const population = ids.reduce((s, id) => s + counts[id]!, 0)
  if (population <= total) return { ...counts }
  let base = Object.fromEntries(ids.map((id) => [id, Math.min(counts[id]!, floor)])) as Record<string, number>
  if (ids.reduce((s, id) => s + base[id]!, 0) > total) {
    const f = Math.max(1, Math.floor(total / ids.length)) // too many rules for the floor: shrink it
    base = Object.fromEntries(ids.map((id) => [id, Math.min(counts[id]!, f)])) as Record<string, number>
  }
  const take = { ...base }
  let left = total - ids.reduce((s, id) => s + take[id]!, 0)
  while (left > 0) {
    const room = ids.filter((id) => take[id]! < counts[id]!)
    if (room.length === 0) break
    const weight = room.reduce((s, id) => s + counts[id]!, 0)
    // largest remainder, weighted by each rule's row count, capped by the rows it still has
    const want = room.map((id) => {
      const exact = (left * counts[id]!) / weight
      return { id, whole: Math.floor(exact), frac: exact - Math.floor(exact) }
    })
    let given = 0
    for (const w of want) {
      const g = Math.min(w.whole, counts[w.id]! - take[w.id]!)
      take[w.id]! += g
      given += g
    }
    let rest = left - given
    for (const w of want.sort((a, b) => b.frac - a.frac || (a.id < b.id ? -1 : 1))) {
      if (rest <= 0) break
      if (take[w.id]! < counts[w.id]!) {
        take[w.id]!++
        rest--
        given++
      }
    }
    left -= given
    if (given === 0) break
  }
  return take
}

export function stratify<T extends { rule_id: string }>(rows: T[], total: number, seed: number): T[] {
  const by = new Map<string, T[]>()
  for (const r of rows) by.set(r.rule_id, [...(by.get(r.rule_id) ?? []), r])
  const counts = Object.fromEntries([...by].map(([id, xs]) => [id, xs.length]))
  const take = allocate(counts, total)
  const rand = rng(seed)
  const out: T[] = []
  for (const id of Object.keys(counts).sort()) out.push(...shuffle(by.get(id)!, rand).slice(0, take[id]))
  return out
}

export function wilson(k: number, n: number, z = 1.96): { lo: number; hi: number } {
  if (n === 0) return { lo: 0, hi: 1 }
  const p = k / n
  const d = 1 + (z * z) / n
  const c = p + (z * z) / (2 * n)
  const m = z * Math.sqrt((p * (1 - p)) / n + (z * z) / (4 * n * n))
  return { lo: Math.max(0, (c - m) / d), hi: Math.min(1, (c + m) / d) }
}

export function spotcheck<T extends { id: string; unsure?: boolean }>(items: T[], frac: number, seed: number): T[] {
  const n = Math.ceil(items.length * frac)
  const pick = new Set(shuffle(items, rng(seed)).slice(0, n).map((i) => i.id))
  return items.filter((i) => pick.has(i.id) || i.unsure)
}

// ---------- items ----------

export interface Item {
  id: string // journal seq
  seq: number
  kind: "deny" | "sendback"
  rule_id: string
  session_id: string
  time: number
  reason: string // this rule's own message
  tool?: string
  arg?: string // exact command or path, scrubbed
  cwd?: string
  reply?: string // agent reply tail, scrubbed
  prompt?: string // user prompt of the turn
  turn_calls: string[]
  next_action?: string
  transcript: "claude" | "opencode" | "none"
}

export interface Label {
  id: string
  value: "TRUE" | "FALSE"
  confidence: number
  unsure: boolean
  agree: boolean // the swapped-order question gave the same label
}

interface Row {
  seq: number
  session_id: string
  time: number
  event: string
  rule_id: string
  reason: string | null
  data_json: string | null
}

const stateDir = () => process.env.HARNESS_STATE_DIR ?? join(homedir(), ".local", "state", "harness")
const outDir = () => join(stateDir(), "precision")
const cut = (s: string, n: number) => (s.length > n ? s.slice(0, n) + "…" : s)
const oneLine = (s: string) => s.replace(/\s+/g, " ").trim()

// The sendback reason joins one line per failed check. Pull out this rule's own line.
export function ruleMessage(rule: string, reason: string): string {
  const mine = reason.split("\n").find((l) => l.startsWith(`[${rule}]`))
  return mine ?? reason.split("\n")[0] ?? ""
}

export function loadRows(ledgerPath: string): Row[] {
  const db = new Database(ledgerPath, { readonly: true })
  try {
    return db
      .query(
        `select seq, session_id, time, event, rule_id, reason, data_json from journal
         where (outcome='deny' or event='stop.sendback') and rule_id is not null and session_id is not null
         and session_id not like 'probe-%' order by seq`,
      )
      .all() as Row[]
  } finally {
    db.close()
  }
}

// ---------- raw transcripts ----------

interface Ev {
  t: number
  kind: "prompt" | "call" | "text"
  text: string
}

const claudeRoot = () => join(process.env.HOME || homedir(), ".claude", "projects")
const opencodeDb = () => join(process.env.HOME || homedir(), ".local", "share", "opencode", "opencode.db")

function callText(name: string, input: any): string {
  const v = input?.command ?? input?.file_path ?? input?.path ?? input?.prompt ?? input?.pattern ?? JSON.stringify(input ?? {})
  return `${name}: ${oneLine(String(v))}`
}

export function claudeEvents(jsonl: string): Ev[] {
  const out: Ev[] = []
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue
    let d: any
    try {
      d = JSON.parse(line)
    } catch {
      continue
    }
    const t = Date.parse(d.timestamp ?? "")
    if (!Number.isFinite(t) || !d.message) continue
    const c = d.message.content
    if (d.type === "user" && !d.isMeta) {
      const text = typeof c === "string" ? c : (c ?? []).filter((b: any) => b.type === "text").map((b: any) => b.text).join("\n")
      if (text && !text.startsWith("<") && !text.startsWith("Base directory for this skill"))
        out.push({ t, kind: "prompt", text })
    } else if (d.type === "assistant" && Array.isArray(c)) {
      for (const b of c) {
        if (b.type === "tool_use") out.push({ t, kind: "call", text: callText(b.name, b.input) })
        else if (b.type === "text" && b.text?.trim()) out.push({ t, kind: "text", text: b.text })
      }
    }
  }
  return out
}

export function opencodeEvents(db: Database, session: string): Ev[] {
  const out: Ev[] = []
  const users = db
    .query(`select time_created t, data from session_message where session_id=? and type='user'`)
    .all(session) as { t: number; data: string }[]
  for (const u of users) {
    try {
      const text = JSON.parse(u.data).text
      if (text) out.push({ t: u.t, kind: "prompt", text })
    } catch {}
  }
  const parts = db
    .query(`select time_created t, type, data from session_part where session_id=? and type in ('tool','text')`)
    .all(session) as { t: number; type: string; data: string }[]
  for (const p of parts) {
    try {
      const d = JSON.parse(p.data)
      if (p.type === "tool") out.push({ t: p.t, kind: "call", text: callText(d.name, d.state?.input) })
      else if (d.text?.trim()) out.push({ t: p.t, kind: "text", text: d.text })
    } catch {}
  }
  return out.sort((a, b) => a.t - b.t)
}

function findClaude(session: string): string | null {
  const root = claudeRoot()
  if (!existsSync(root)) return null
  for (const d of readdirSync(root)) {
    const f = join(root, d, `${session}.jsonl`)
    if (existsSync(f)) return f
  }
  return null
}

// Prompt of the turn, the calls made in that turn, and the agent's first action after the decision.
export function turnContext(evs: Ev[], time: number, denied?: string) {
  const before = evs.filter((e) => e.t <= time)
  const lastPrompt = [...before].reverse().find((e) => e.kind === "prompt")
  const calls = before.filter((e) => e.kind === "call" && e.t >= (lastPrompt?.t ?? 0)).map((e) => e.text)
  const after = evs.find((e) => e.t > time && (e.kind === "call" || e.kind === "text") && e.text !== denied)
  const nextPrompt = evs.find((e) => e.t > time && e.kind === "prompt")
  return {
    prompt: lastPrompt?.text,
    calls,
    next: after ? `${after.kind === "call" ? "tool call" : "reply"} ${after.text}` : nextPrompt ? "none; the user spoke next" : undefined,
  }
}

export function buildItems(rows: Row[], opts: { ledger?: string } = {}): Item[] {
  const oc = existsSync(opencodeDb()) ? new Database(opencodeDb(), { readonly: true }) : null
  const cache = new Map<string, { kind: Item["transcript"]; evs: Ev[] }>()
  const evsFor = (sid: string) => {
    let hit = cache.get(sid)
    if (!hit) {
      const f = sid.startsWith("ses_") ? null : findClaude(sid)
      if (f) hit = { kind: "claude", evs: claudeEvents(readFileSync(f, "utf8")) }
      else if (oc && sid.startsWith("ses_")) {
        const evs = opencodeEvents(oc, sid)
        hit = { kind: evs.length ? "opencode" : "none", evs }
      } else hit = { kind: "none", evs: [] }
      cache.set(sid, hit)
    }
    return hit
  }
  let cwds = new Map<string, string>()
  const ledger = opts.ledger
  if (ledger) {
    const db = new Database(ledger, { readonly: true })
    cwds = new Map((db.query(`select id, cwd from sessions where cwd is not null`).all() as { id: string; cwd: string }[]).map((r) => [r.id, r.cwd]))
    db.close()
  }
  const items = rows.map((r): Item => {
    const data = r.data_json ? JSON.parse(r.data_json) : {}
    const kind = r.event === "stop.sendback" ? "sendback" : "deny"
    const { kind: transcript, evs } = evsFor(r.session_id)
    const ctx = turnContext(evs, r.time, kind === "deny" ? data.arg && callText(data.tool ?? "", { command: data.arg }) : undefined)
    return {
      id: String(r.seq),
      seq: r.seq,
      kind,
      rule_id: r.rule_id,
      session_id: r.session_id,
      time: r.time,
      reason: scrub(ruleMessage(r.rule_id, r.reason ?? "")),
      tool: data.tool,
      arg: typeof data.arg === "string" ? scrub(data.arg) : undefined,
      cwd: data.dir ?? cwds.get(r.session_id),
      reply: typeof data.reply === "string" ? scrub(data.reply) : undefined,
      prompt: ctx.prompt ? scrub(ctx.prompt) : undefined,
      turn_calls: ctx.calls.map(scrub),
      next_action: ctx.next ? scrub(ctx.next) : undefined,
      transcript,
    }
  })
  oc?.close()
  return items
}

// ---------- Jev ----------

// A short, scrubbed summary. Never the whole transcript.
export function evidenceState(it: Item): string {
  const calls = it.turn_calls.slice(-5).map((c) => cut(c, 110))
  return JSON.stringify({
    rule: it.rule_id,
    rule_message: cut(it.reason, 220),
    kind: it.kind === "deny" ? "tool call blocked before it ran" : "agent turn sent back before it could end",
    user_prompt: it.prompt ? cut(oneLine(it.prompt), 300) : "(not found)",
    ...(it.kind === "deny"
      ? { blocked_call: cut(`${it.tool ?? ""}: ${it.arg ?? ""}`, 450), cwd: it.cwd ?? "(unknown)" }
      : { agent_reply_end: it.reply ? cut(it.reply.slice(-550), 550) : "(not recorded)", tool_calls_this_turn: calls }),
    agent_next_action: it.next_action ? cut(oneLine(it.next_action), 220) : "(not found)",
  })
}

const MEANING = {
  TRUE: "right to fire: the message describes a real problem",
  FALSE: "should not have fired: the message is wrong or does not apply",
}

export function jevRequest(it: Item) {
  const text =
    "A harness rule fired with `state.rule_message`. Was it right to fire, judging only from `state`?"
  return {
    state: evidenceState(it),
    questions: {
      a: { type: "choice", instructions: text, criteria: { TRUE: MEANING.TRUE, FALSE: MEANING.FALSE } },
      // same question, options in the other order: Jev can lean toward the first option
      b: { type: "choice", instructions: text, criteria: { FALSE: MEANING.FALSE, TRUE: MEANING.TRUE } },
    },
  }
}

export interface JevAnswers {
  a?: { choice?: string; confidence?: number }
  b?: { choice?: string; confidence?: number }
}

export function toLabel(id: string, ans: JevAnswers, bar = 0.8): Label | null {
  const a = ans.a
  const b = ans.b
  if (!a?.choice || (a.choice !== "TRUE" && a.choice !== "FALSE")) return null
  const agree = b?.choice === a.choice
  const confidence = Math.min(a.confidence ?? 0, b?.confidence ?? 0)
  return { id, value: a.choice, confidence, agree, unsure: !agree || confidence < bar }
}

async function jevCli(req: object): Promise<JevAnswers> {
  const p = Bun.spawn(["jev", "--raw", "-"], { stdin: new Blob([JSON.stringify(req)]), stdout: "pipe", stderr: "pipe" })
  const out = await new Response(p.stdout).text()
  if ((await p.exited) !== 0) throw new Error((await new Response(p.stderr).text()).slice(0, 200))
  const j = JSON.parse(out)
  return (j.answers ?? j) as JevAnswers
}

// ---------- report ----------

export interface RuleStat {
  rule: string
  n: number
  false: number
  rate: number
  lo: number
  hi: number
  unsure: number
  flag: boolean
}

export function stats(items: Item[], labels: Label[]): RuleStat[] {
  const lab = new Map(labels.map((l) => [l.id, l]))
  const rules = [...new Set(items.map((i) => i.rule_id))].sort()
  return rules.map((rule) => {
    const ls = items.filter((i) => i.rule_id === rule).map((i) => lab.get(i.id)).filter((l): l is Label => !!l)
    const f = ls.filter((l) => l.value === "FALSE").length
    const w = wilson(f, ls.length)
    const rate = ls.length ? f / ls.length : 0
    return { rule, n: ls.length, false: f, rate, lo: w.lo, hi: w.hi, unsure: ls.filter((l) => l.unsure).length, flag: w.hi > 0.15 || rate > 0.05 }
  })
}

export function table(rows: RuleStat[]): string {
  const pct = (x: number) => (x * 100).toFixed(1) + "%"
  const head = "| rule | n | false | false rate | Wilson 95% | unsure | flag |\n|---|---|---|---|---|---|---|\n"
  return (
    head +
    rows.map((r) => `| ${r.rule} | ${r.n} | ${r.false} | ${pct(r.rate)} | ${pct(r.lo)}–${pct(r.hi)} | ${r.unsure} | ${r.flag ? "OVER" : "ok"} |`).join("\n")
  )
}

export function spotcheckMd(items: Item[], labels: Label[], seed: number): string {
  const lab = new Map(labels.map((l) => [l.id, l]))
  const rows = items.map((i) => ({ i, l: lab.get(i.id) })).filter((x): x is { i: Item; l: Label } => !!x.l)
  const pick = spotcheck(rows.map((x) => ({ id: x.i.id, unsure: x.l.unsure })), 0.2, seed)
  const chosen = new Set(pick.map((p) => p.id))
  const body = rows
    .filter((x) => chosen.has(x.i.id))
    .sort((a, b) => (a.i.rule_id < b.i.rule_id ? -1 : a.i.rule_id > b.i.rule_id ? 1 : a.i.seq - b.i.seq))
    .map(({ i, l }) => {
      const st = JSON.parse(evidenceState(i))
      return [
        `## #${i.seq} ${i.rule_id} (${i.kind})${l.unsure ? " UNSURE" : ""}`,
        `Jev: **${l.value}** (confidence ${l.confidence.toFixed(2)}${l.agree ? "" : ", swapped-order answer disagreed"}). TRUE = rule was right to fire.`,
        "",
        `- [ ] I agree with Jev   - [ ] I disagree (the label should be ${l.value === "TRUE" ? "FALSE" : "TRUE"})`,
        "",
        `- rule message: ${st.rule_message}`,
        `- user prompt: ${st.user_prompt}`,
        ...(i.kind === "deny"
          ? [`- blocked call: \`${st.blocked_call.replace(/`/g, "'")}\``, `- cwd: ${st.cwd}`]
          : [`- agent reply end: ${oneLine(st.agent_reply_end)}`, `- tool calls this turn: ${st.tool_calls_this_turn.join(" ; ") || "(none found)"}`]),
        `- next action: ${st.agent_next_action}`,
        `- session ${i.session_id}, transcript: ${i.transcript}`,
        "",
      ].join("\n")
    })
  return `# Precision spot-check\n\n${chosen.size} of ${rows.length} items: a random 20% (fixed seed ${seed}) plus every UNSURE item. Tick one box per item.\n\n${body.join("\n")}`
}

// ---------- CLI ----------

const readJsonl = <T>(f: string): T[] => readFileSync(f, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l) as T)
const writeJsonl = (f: string, xs: unknown[]) => writeFileSync(f, xs.map((x) => JSON.stringify(x)).join("\n") + "\n")
const arg = (argv: string[], name: string) => {
  const i = argv.indexOf(name)
  return i >= 0 ? argv[i + 1] : undefined
}

export async function main(argv: string[]): Promise<void> {
  const [cmd] = argv
  const dir = outDir()
  mkdirSync(dir, { recursive: true })
  const seed = Number(arg(argv, "--seed") ?? 1)
  if (cmd === "sample") {
    const ledger = arg(argv, "--ledger") ?? join(stateDir(), "ledger.db")
    const rows = loadRows(ledger)
    const picked = stratify(rows.map((r) => ({ ...r, rule_id: r.rule_id })), Number(arg(argv, "--total") ?? 200), seed)
    const items = buildItems(picked, { ledger })
    writeJsonl(join(dir, "items.jsonl"), items)
    const cov = items.reduce((m, i) => ({ ...m, [i.transcript]: (m[i.transcript] ?? 0) + 1 }), {} as Record<string, number>)
    console.log(`population ${rows.length}, sampled ${items.length}, transcripts ${JSON.stringify(cov)} -> ${join(dir, "items.jsonl")}`)
  } else if (cmd === "label") {
    // --requests <file>: write one Jev request per item and stop (for a host that holds the Jev credential).
    // --answers <file>: read {id: answers} written by that host, instead of calling the jev CLI.
    const items = readJsonl<Item>(join(dir, "items.jsonl"))
    const reqFile = arg(argv, "--requests")
    if (reqFile) {
      writeFileSync(reqFile, JSON.stringify(Object.fromEntries(items.map((i) => [i.id, jevRequest(i)]))))
      console.log(`${items.length} requests -> ${reqFile}`)
      return
    }
    const ansFile = arg(argv, "--answers")
    const given: Record<string, JevAnswers> = ansFile ? JSON.parse(readFileSync(ansFile, "utf8")) : {}
    const labels: Label[] = []
    for (const it of items) {
      const ans = ansFile ? given[it.id] : await jevCli(jevRequest(it)).catch(() => undefined)
      const l = ans && toLabel(it.id, ans)
      if (l) labels.push(l)
      else console.error(`no usable Jev answer for #${it.id}`)
    }
    writeJsonl(join(dir, "labels.jsonl"), labels)
    console.log(`${labels.length}/${items.length} labelled, ${labels.filter((l) => l.unsure).length} unsure -> ${join(dir, "labels.jsonl")}`)
  } else if (cmd === "report") {
    const items = readJsonl<Item>(join(dir, "items.jsonl"))
    const labels = readJsonl<Label>(join(dir, "labels.jsonl"))
    const rows = stats(items, labels)
    const t = table(rows)
    writeFileSync(join(dir, "report.md"), t + "\n")
    // src/eval/daily.ts reads this for T2 (stop-* rules) and T2b (the rest).
    writeFileSync(join(dir, "report.json"), JSON.stringify(rows, null, 1) + "\n")
    writeFileSync(join(dir, "spotcheck.md"), spotcheckMd(items, labels, seed))
    console.log(t)
    console.log(`\nspotcheck: ${join(dir, "spotcheck.md")}`)
  } else {
    console.error("usage: precision.ts sample|label|report")
    process.exit(2)
  }
}

if (import.meta.main) await main(process.argv.slice(2))
