// approve_command: show Alex one verbatim `gh` command (MCP elicitation in Claude Code, question-tool offer in OpenCode) and execute it as argv (no shell) on his Yes.
import type { Database } from "bun:sqlite"
import type { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { consume, holds } from "../ledger/authority.ts"
import { append, upsertSession } from "../ledger/journal.ts"
import { createQuestionOffer, elicitConfirm, questionToolClient, type OfferQuestion } from "../mcp/confirm.ts"
import { REPO_RE, runGhForRepo, spawnGh, type Gh } from "./merge.ts"

const MAX_COMMAND_LEN = 1000
// Reject shell metacharacters, backslashes, newlines, and NUL in the raw string before quote parsing.
const FORBIDDEN_RAW = /[;&|`$<>()\\\r\n\0]/
const SUBCMD_WORD = /^[a-z][a-z0-9-]*$/
const GH_BUILTINS = new Set([
  "api", "attestation", "browse", "cache", "gist", "gpg-key", "issue", "label", "org", "pr", "project",
  "release", "repo", "ruleset", "run", "search", "secret", "ssh-key", "status", "variable", "workflow",
])

export type ParseResult =
  | { ok: true; trimmed: string; argv: string[]; args: string[] }
  | { ok: false; reason: string }

export function parseGhCommand(raw: string): ParseResult {
  if (raw.length > MAX_COMMAND_LEN) return { ok: false, reason: `command is longer than ${MAX_COMMAND_LEN} characters` }
  if (FORBIDDEN_RAW.test(raw)) return { ok: false, reason: "command contains forbidden shell syntax or control characters" }

  const trimmed = raw.trim()
  if (!trimmed) return { ok: false, reason: "empty command" }

  const argv: string[] = []
  let quote: "'" | '"' | null = null
  let cur = ""
  let inToken = false

  for (let i = 0; i < trimmed.length; i++) {
    const ch = trimmed[i]!
    if (quote === null) {
      if (ch === " " || ch === "\t") {
        if (inToken) {
          argv.push(cur)
          cur = ""
          inToken = false
        }
      } else if (ch === "'" || ch === '"') {
        quote = ch
        inToken = true
      } else {
        cur += ch
        inToken = true
      }
    } else if (ch === quote) {
      quote = null
    } else {
      cur += ch
    }
  }
  if (quote !== null) return { ok: false, reason: "unclosed quote in command" }
  if (inToken) argv.push(cur)

  if (argv[0] !== "gh") return { ok: false, reason: "first word must be `gh`" }
  const args = argv.slice(1)
  if (args.length === 0 || args.every((x) => x === "")) return { ok: false, reason: "missing gh subcommand" }
  // Built-in gh commands only. An alias can run a shell (`gh alias set x '!…' --shell`) and an extension runs any
  // binary, so the text Alex reads would not be what runs; gh never lets an alias shadow a built-in. auth, config
  // and codespace (ssh, exec) are left out: they change credentials or run commands elsewhere.
  if (!GH_BUILTINS.has(args[0]!)) return { ok: false, reason: `gh ${args[0]} is not an allowed built-in gh command` }

  return { ok: true, trimmed, argv, args }
}

function extractRepo(args: string[]): string | null {
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "--") break
    let candidate: string | undefined
    if (a === "-R" || a === "--repo") candidate = args[i + 1]
    else if (a.startsWith("--repo=")) candidate = a.slice("--repo=".length)
    else if (a.startsWith("-R=")) candidate = a.slice("-R=".length)
    if (candidate && REPO_RE.test(candidate)) return candidate
  }
  return null
}

function firstPositional(args: string[], start: number, valueFlags: Set<string>): string | null {
  let afterDoubleDash = false
  for (let i = start; i < args.length; i++) {
    const a = args[i]!
    if (!afterDoubleDash && a === "--") {
      afterDoubleDash = true
      continue
    }
    if (!afterDoubleDash && a.startsWith("-")) {
      if (!a.includes("=") && valueFlags.has(a)) i++
      continue
    }
    return a
  }
  return null
}

function formatPrTarget(repo: string | null, pr: string | null): string {
  if (pr && /^\d+$/.test(pr)) return repo ? `${repo}#${pr}` : `#${pr}`
  if (pr) return repo ? `${repo} ${pr}` : pr
  return repo ? `current PR in ${repo}` : "current PR"
}

const PR_MERGE_VALUE_FLAGS = new Set(["-R", "--repo", "-b", "--body", "-F", "--body-file", "-t", "--subject", "--match-head-commit", "-A", "--author-email"])
const PR_REVIEW_VALUE_FLAGS = new Set(["-R", "--repo", "-b", "--body", "-F", "--body-file"])
const API_VALUE_FLAGS = new Set(["-X", "--method", "-H", "--header", "-f", "--raw-field", "-F", "--field", "--input", "-q", "--jq", "-t", "--template", "--hostname", "--cache", "--preview", "-p"])

export function readGhCommand(args: string[], repo: string | null): string {
  if (args[0] === "pr" && args[1] === "merge") {
    const pr = firstPositional(args, 2, PR_MERGE_VALUE_FLAGS)
    const flags = new Set<string>()
    for (let i = 2; i < args.length; i++) {
      const a = args[i]!
      if (a === "--") break
      if (a.startsWith("-")) {
        flags.add(a.split("=", 1)[0]!)
        if (!a.includes("=") && PR_MERGE_VALUE_FLAGS.has(a)) i++
      }
    }
    const methods: string[] = []
    if (flags.has("--merge") || flags.has("-m")) methods.push("MERGE COMMIT")
    if (flags.has("--squash") || flags.has("-s")) methods.push("SQUASH")
    if (flags.has("--rebase") || flags.has("-r")) methods.push("REBASE")
    const details = [methods.length ? methods.join("+") : "repo default"]
    if (flags.has("--admin")) details.push("ADMIN BYPASS")
    if (flags.has("--auto")) details.push("AUTO/QUEUE")
    return `Merge ${formatPrTarget(repo, pr)} (${details.join(", ")})`
  }

  if (args[0] === "pr" && args[1] === "review") {
    let isApprove = false
    for (let i = 2; i < args.length; i++) {
      const a = args[i]!
      if (a === "--") break
      if (a === "--approve" || a === "-a") isApprove = true
      else if (a.startsWith("-") && !a.includes("=") && PR_REVIEW_VALUE_FLAGS.has(a)) i++
    }
    if (isApprove) {
      const pr = firstPositional(args, 2, PR_REVIEW_VALUE_FLAGS)
      return `APPROVE review on ${formatPrTarget(repo, pr)}`
    }
  }

  if (args[0] === "api") {
    let method: string | null = null
    let hasBody = false
    for (let i = 1; i < args.length; i++) {
      const a = args[i]!
      if (a === "--") break
      if (a === "-X" || a === "--method") {
        const v = args[++i]
        if (v) method = v.toUpperCase()
      } else if (a.startsWith("--method=")) {
        const v = a.slice("--method=".length)
        if (v) method = v.toUpperCase()
      } else if (a.startsWith("-X=")) {
        const v = a.slice("-X=".length)
        if (v) method = v.toUpperCase()
      } else if (a.length > 2 && a.startsWith("-X")) {
        method = a.slice(2).toUpperCase()
      } else if (
        a === "-f" ||
        a === "-F" ||
        a === "--field" ||
        a === "--raw-field" ||
        a === "--input"
      ) {
        hasBody = true
        i++
      } else if (
        a.startsWith("--field=") ||
        a.startsWith("--raw-field=") ||
        a.startsWith("--input=") ||
        (a.length > 2 && (a.startsWith("-f") || a.startsWith("-F")))
      ) {
        hasBody = true
      } else if (a.startsWith("-") && !a.includes("=") && API_VALUE_FLAGS.has(a)) {
        i++
      }
    }
    const resolvedMethod = method ?? (hasBody ? "POST" : "GET")
    const path = firstPositional(args, 1, API_VALUE_FLAGS)
    return path ? `API ${resolvedMethod} ${path}` : `API ${resolvedMethod}`
  }

  const sub: string[] = []
  for (const a of args) {
    if (sub.length >= 2 || !SUBCMD_WORD.test(a)) break
    sub.push(a)
  }
  return `gh ${sub.length ? sub.join(" ") : args[0]}`
}

function postMergeState(repo: string | null, pr: string | null, run: Gh): string {
  const viewArgs = ["pr", "view", ...(pr ? [pr] : []), ...(repo ? ["-R", repo] : []), "--json", "state,autoMergeRequest"]
  const vr = repo ? runGhForRepo(repo, viewArgs, run).r : run(viewArgs)
  try {
    const j = JSON.parse(vr.stdout) as { state?: unknown; autoMergeRequest?: unknown }
    const state = typeof j?.state === "string" && j.state ? j.state : "UNKNOWN"
    if (state === "MERGED") return "MERGED"
    if (j?.autoMergeRequest != null) return "QUEUED/auto-merge enabled, not merged yet"
    return `state: ${state}`
  } catch {
    return "state: UNKNOWN"
  }
}

export async function approveCommand(
  server: Server | undefined,
  db: Database,
  a: { session: string; command: string; reason?: string },
  run: Gh = spawnGh,
): Promise<{ ok: boolean; message: string; code?: number; output?: string; state?: string; needs_question?: boolean; questions?: OfferQuestion[] }> {
  const parsed = parseGhCommand(a.command)
  if (!parsed.ok) return { ok: false, message: `Refused: ${parsed.reason}.` }

  const { trimmed, argv, args } = parsed
  const repo = extractRepo(args)
  const reading = readGhCommand(args, repo)
  const why = a.reason?.trim()
  // Hosts fold long messages (Claude Code shows the first lines, then "+N more"), so the short reading of what
  // will happen comes first and the verbatim command right under it.
  // A command with no special reading falls back to "gh <subcommand>", which only repeats the command line: skip it.
  const head = reading.startsWith("gh ") ? "" : `${reading}\n`
  const message = `${head}${trimmed}` + (why ? `\nWhy: ${why}` : "")

  let approvedMessage = message
  let tokenId: string | undefined
  if (questionToolClient(server?.getClientVersion()?.name)) {
    const target = `cmd ${trimmed}`
    const token = holds(db, { kind: "merge", session: a.session, target })
    if (!token || !consume(db, token)) {
      return createQuestionOffer(db, {
        session: a.session,
        kind: "merge",
        target,
        header: "Run command",
        question: message,
        options: [
          { label: "Yes, run it", description: "Runs this exact command once, now." },
          { label: "No", description: "Nothing runs." },
        ],
        message: "Pass `questions` verbatim to the question tool, then call approve_command again with the same command.",
      })
    }
    tokenId = token
  } else {
    const res = await elicitConfirm(server, message, "Yes, run it")
    const manualFallback = `Could not ask Alex directly. He can run it himself: ! ${trimmed}`

    if (res.status === "unsupported") return { ok: false, message: manualFallback }
    if (res.status === "failed") {
      upsertSession(db, { id: a.session, tool: "unknown" })
      append(db, {
        session_id: a.session,
        event: "command.failed",
        outcome: "deny",
        reason: res.error,
        data: { command: trimmed, argv, message: res.message, ...(res.response ? { response: res.response } : {}) },
      })
      return { ok: false, message: manualFallback }
    }
    if (res.status === "declined") {
      upsertSession(db, { id: a.session, tool: "unknown" })
      append(db, {
        session_id: a.session,
        event: "command.declined",
        outcome: "deny",
        reason: res.reason,
        data: { command: trimmed, argv, message: res.message, response: res.response },
      })
      return { ok: false, message: "Alex said No. Nothing was run." }
    }
    approvedMessage = res.message
  }

  upsertSession(db, { id: a.session, tool: "unknown" })
  append(db, {
    session_id: a.session,
    event: "command.approved",
    outcome: "allow",
    prompt_text: approvedMessage,
    data: {
      command: trimmed,
      argv,
      message: approvedMessage,
      ...(tokenId ? { token_id: tokenId } : {}),
      ...(repo ? { repo } : {}),
      ...(why ? { reason: why } : {}),
    },
  })

  const exec = repo ? runGhForRepo(repo, args, run) : { user: null, r: run(args) }
  const { r, user } = exec
  const output = [r.stdout, r.stderr].filter((s) => s.trim() !== "").join("\n").trim().slice(-2000)

  if (r.code === 0) {
    const mergeState = args[0] === "pr" && args[1] === "merge"
      ? postMergeState(repo, firstPositional(args, 2, PR_MERGE_VALUE_FLAGS), run)
      : undefined
    append(db, {
      session_id: a.session,
      event: "command.done",
      outcome: "allow",
      data: { command: trimmed, argv, code: r.code, output, account: user ?? "default", ...(mergeState ? { state: mergeState } : {}) },
    })
    const head = `Ran \`${trimmed}\`${user ? ` as ${user}` : ""} (exit 0).${output ? `\n${output}` : ""}`
    return {
      ok: true,
      code: r.code,
      message: mergeState ? `${head}\n${mergeState}` : head,
      output,
      ...(mergeState ? { state: mergeState } : {}),
    }
  }

  append(db, {
    session_id: a.session,
    event: "command.failed",
    outcome: "deny",
    reason: output || `exit ${r.code}`,
    data: { command: trimmed, argv, code: r.code, output, account: user ?? "default" },
  })
  return {
    ok: false,
    code: r.code,
    message: `\`${trimmed}\` failed (exit ${r.code})${user ? ` as ${user}` : ""}.${output ? `\n${output}` : ""}`,
    output,
  }
}
