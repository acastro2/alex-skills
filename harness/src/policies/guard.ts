// tool.before for shell, edit, write and Code Mode execute: destructive, authority, path and code guards (Phase 1).
import { homedir } from "node:os"
import { checkShell } from "../shell/rules.ts"
import { checkPath } from "../shell/paths.ts"
import { shellCtx } from "../shell/ctx.ts"
import { guardPagePort } from "./pageport.ts"
import { guardPrBody } from "./prbody.ts"
import { hit, allow, type Env, type Out } from "./util.ts"
import { guardPush } from "./worker.ts"
import { guardWorktree } from "./worktree.ts"

const SHELL_RULES = ["recursive-delete", "merge-in-shell", "destructive-git", "harness-self", "ledger-write", "harness-config-write", "long-wait", "opaque-exec"]
export const FORCE_WORKTREE_MSG = "Force-removing a worktree discards modified and untracked files. Remove without `force: true`, or ask Alex."

// shellCtx runs 3 git calls. Cache per cwd for a few seconds: the OpenCode plugin lives for hours.
const CTX_TTL_MS = 5000
const ctxCache = new Map<string, { at: number; ctx: ReturnType<typeof shellCtx> }>()

export function ctxFor(cwd: string) {
  const c = ctxCache.get(cwd)
  if (c && Date.now() - c.at < CTX_TTL_MS) return c.ctx
  const ctx = shellCtx(cwd)
  ctxCache.set(cwd, { at: Date.now(), ctx })
  return ctx
}

export function repoOf(cwd: string): string | null {
  return ctxFor(cwd).repoRoot ?? null
}

export function guardShell(env: Env): Out | null {
  const i = env.ev.input ?? {}
  const command = String(i.command ?? "")
  if (!command.trim()) return null
  const cwd = String(i.cwd ?? env.ev.cwd)
  const ctx = ctxFor(cwd)
  const background = i.background === true || i.run_in_background === true
  const rawTimeout = i.timeout
  const timeoutMs =
    typeof rawTimeout === "number"
      ? rawTimeout
      : typeof rawTimeout === "string" && rawTimeout.trim() !== ""
        ? Number(rawTimeout)
        : undefined
  const skipped: string[] = []
  let advised: Out | null = null
  let rules = background ? SHELL_RULES.filter((r) => r !== "long-wait") : SHELL_RULES
  while (rules.length) {
    const found = checkShell(command, { ...ctx, timeoutMs, only: rules })
    if (!found) break
    const out = hit(env, found.ruleId, found.message)
    if (!out) {
      skipped.push(found.ruleId)
    } else if (out.decision.outcome === "deny") {
      return skipped.length ? { ...out, data: { ...out.data, skipped } } : out
    } else {
      advised ??= out
    }
    rules = rules.filter((r) => r !== found.ruleId)
  }
  if (advised) return skipped.length ? { ...advised, data: { ...advised.data, skipped } } : advised
  return skipped.length ? allow({ data: { skipped } }) : null
}

export function guardPath(env: Env): Out | null {
  const i = env.ev.input ?? {}
  const p = String(i.path ?? "")
  if (!p) return null
  const op = env.ev.toolName === "write" ? "write" : "edit"
  const found = checkPath(p, op, { home: process.env.HOME || homedir(), cwd: env.ev.cwd })
  return found ? hit(env, found.ruleId, found.message) : null
}

// ---- Code Mode `execute` guard ----

type TplPart = { str: string } | { expr: Tok[] }
type Tok = { kind: "id" | "str" | "num" | "regex" | "punct"; value: string } | { kind: "tpl"; parts: TplPart[] }

const REGEX_BEFORE_ID = new Set(["return", "case", "throw", "in", "of", "typeof", "void", "delete", "new", "await", "yield", "else", "do"])
const SHELL_CALLS = new Set(["shell", "bash", "execSync", "execFile", "execFileSync", "spawn", "spawnSync", "runShell", "runCommand"])
const EXEC_RECEIVERS = new Set(["tools", "cp", "child_process", "childProcess", "proc", "process", "sh", "bun", "Bun", "opencode"])

function canStartRegex(prev: Tok | undefined): boolean {
  if (!prev) return true
  if (prev.kind === "id") return REGEX_BEFORE_ID.has(prev.value)
  if (prev.kind === "punct") return prev.value !== ")" && prev.value !== "]" && prev.value !== "++" && prev.value !== "--"
  return false
}

function decodeEscape(src: string, i: number): { ch: string; next: number } {
  const c = src[i]
  if (c === "\r") return { ch: "", next: i + (src[i + 1] === "\n" ? 2 : 1) }
  if (c === "\n") return { ch: "", next: i + 1 }
  if (c === "n") return { ch: "\n", next: i + 1 }
  if (c === "r") return { ch: "\r", next: i + 1 }
  if (c === "t") return { ch: "\t", next: i + 1 }
  if (c === "b") return { ch: "\b", next: i + 1 }
  if (c === "f") return { ch: "\f", next: i + 1 }
  if (c === "v") return { ch: "\v", next: i + 1 }
  if (c === "0") return { ch: "\0", next: i + 1 }
  if (c === "x" && /^[0-9a-fA-F]{2}/.test(src.slice(i + 1, i + 3))) {
    return { ch: String.fromCharCode(parseInt(src.slice(i + 1, i + 3), 16)), next: i + 3 }
  }
  if (c === "u") {
    if (src[i + 1] === "{") {
      const end = src.indexOf("}", i + 2)
      const hex = end > i + 2 ? src.slice(i + 2, end) : ""
      if (/^[0-9a-fA-F]+$/.test(hex)) {
        const cp = parseInt(hex, 16)
        if (cp <= 0x10ffff) return { ch: String.fromCodePoint(cp), next: end + 1 }
      }
    } else if (/^[0-9a-fA-F]{4}/.test(src.slice(i + 1, i + 5))) {
      return { ch: String.fromCharCode(parseInt(src.slice(i + 1, i + 5), 16)), next: i + 5 }
    }
  }
  return { ch: c ?? "", next: i + 1 }
}

// Tolerant JS lexer: skips comments and regex literals, decodes strings and template literals (with nested `${...}`).
// Never throws on syntax errors or unclosed quotes/braces.
function lex(src: string, start = 0, stopAtBrace = false): { tokens: Tok[]; next: number } {
  const tokens: Tok[] = []
  let i = start
  let braceDepth = 0
  while (i < src.length) {
    const c = src[i]!
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (c === "/" && src[i + 1] === "/") {
      i += 2
      while (i < src.length && src[i] !== "\n") i++
      continue
    }
    if (c === "/" && src[i + 1] === "*") {
      const end = src.indexOf("*/", i + 2)
      i = end < 0 ? src.length : end + 2
      continue
    }
    if (c === "/" && canStartRegex(tokens[tokens.length - 1])) {
      const from = i++
      let inClass = false
      while (i < src.length && src[i] !== "\n" && src[i] !== "\r") {
        if (src[i] === "\\") i += 2
        else if (src[i] === "[") {
          inClass = true
          i++
        } else if (src[i] === "]" && inClass) {
          inClass = false
          i++
        } else if (src[i] === "/" && !inClass) {
          i++
          while (i < src.length && /[a-z]/i.test(src[i]!)) i++
          break
        } else i++
      }
      tokens.push({ kind: "regex", value: src.slice(from, i) })
      continue
    }
    if (c === "'" || c === '"') {
      const q = c
      i++
      let out = ""
      while (i < src.length && src[i] !== q) {
        if (src[i] === "\\" && i + 1 < src.length) {
          const esc = decodeEscape(src, i + 1)
          out += esc.ch
          i = esc.next
        } else {
          out += src[i++]
        }
      }
      if (src[i] === q) i++
      tokens.push({ kind: "str", value: out })
      continue
    }
    if (c === "`") {
      i++
      const parts: TplPart[] = []
      let buf = ""
      while (i < src.length && src[i] !== "`") {
        if (src[i] === "\\" && i + 1 < src.length) {
          const esc = decodeEscape(src, i + 1)
          buf += esc.ch
          i = esc.next
        } else if (src[i] === "$" && src[i + 1] === "{") {
          if (buf) {
            parts.push({ str: buf })
            buf = ""
          }
          const inner = lex(src, i + 2, true)
          parts.push({ expr: inner.tokens })
          i = inner.next
        } else {
          buf += src[i++]
        }
      }
      if (src[i] === "`") i++
      if (buf) parts.push({ str: buf })
      if (parts.every((p) => "str" in p)) {
        tokens.push({ kind: "str", value: parts.map((p) => ("str" in p ? p.str : "")).join("") })
      } else {
        tokens.push({ kind: "tpl", parts })
      }
      continue
    }
    if (stopAtBrace) {
      if (c === "{") braceDepth++
      else if (c === "}") {
        if (braceDepth === 0) return { tokens, next: i + 1 }
        braceDepth--
      }
    }
    if (/[A-Za-z_$]/.test(c)) {
      const from = i++
      while (i < src.length && /[\w$]/.test(src[i]!)) i++
      tokens.push({ kind: "id", value: src.slice(from, i) })
      continue
    }
    if (/\d/.test(c)) {
      const from = i++
      while (i < src.length && /[\w.]/.test(src[i]!)) i++
      tokens.push({ kind: "num", value: src.slice(from, i) })
      continue
    }
    if (src.slice(i, i + 3) === "...") {
      tokens.push({ kind: "punct", value: "..." })
      i += 3
      continue
    }
    const two = src.slice(i, i + 2)
    if (two === "++" || two === "--" || two === "?.") {
      tokens.push({ kind: "punct", value: two })
      i += 2
      continue
    }
    tokens.push({ kind: "punct", value: c })
    i++
  }
  return { tokens, next: i }
}

const isPunct = (t: Tok | undefined, v: string): boolean => t?.kind === "punct" && t.value === v
const isId = (t: Tok | undefined, v: string): boolean => t?.kind === "id" && t.value === v

function skipBalanced(tokens: Tok[], start: number, open: string, close: string): number {
  if (!isPunct(tokens[start], open)) return start
  let depth = 0
  let i = start
  while (i < tokens.length) {
    if (isPunct(tokens[i], open)) depth++
    else if (isPunct(tokens[i], close)) {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return i
}

function sliceInside(tokens: Tok[], openIdx: number, open: string, close: string): { inner: Tok[]; after: number } {
  const after = skipBalanced(tokens, openIdx, open, close)
  const end = after > openIdx + 1 && isPunct(tokens[after - 1], close) ? after - 1 : after
  return { inner: tokens.slice(openIdx + 1, end), after }
}

function renderTpl(parts: TplPart[], constStrs: Map<string, string>): string {
  let out = ""
  for (const p of parts) {
    if ("str" in p) {
      out += p.str
      continue
    }
    const e = p.expr
    if (e.length === 1 && e[0]?.kind === "id" && constStrs.has(e[0].value)) {
      out += constStrs.get(e[0].value)!
    } else if (e.length === 1 && e[0]?.kind === "str") {
      out += e[0].value
    } else {
      out += "$VAR"
    }
  }
  return out
}

function skipOperand(tokens: Tok[], start: number): number {
  let i = start
  if (i >= tokens.length) return i
  if (isPunct(tokens[i], "(")) i = skipBalanced(tokens, i, "(", ")")
  else if (isPunct(tokens[i], "[")) i = skipBalanced(tokens, i, "[", "]")
  else if (isPunct(tokens[i], "{")) i = skipBalanced(tokens, i, "{", "}")
  else i++
  while (i < tokens.length) {
    if (isPunct(tokens[i], ".") || isPunct(tokens[i], "?.")) i += 2
    else if (isPunct(tokens[i], "(")) i = skipBalanced(tokens, i, "(", ")")
    else if (isPunct(tokens[i], "[")) i = skipBalanced(tokens, i, "[", "]")
    else break
  }
  return i
}

function readStringPiece(tokens: Tok[], i: number, constStrs: Map<string, string>): { value: string; next: number } | null {
  const t = tokens[i]
  if (!t) return null
  if (t.kind === "str") return { value: t.value, next: i + 1 }
  if (t.kind === "tpl") return { value: renderTpl(t.parts, constStrs), next: i + 1 }
  if (t.kind === "id" && constStrs.has(t.value)) {
    const after = tokens[i + 1]
    if (!isPunct(after, ".") && !isPunct(after, "?.") && !isPunct(after, "(") && !isPunct(after, "[")) {
      return { value: constStrs.get(t.value)!, next: i + 1 }
    }
  }
  return null
}

function evalStringExpr(tokens: Tok[], start: number, constStrs: Map<string, string>): { value: string; next: number } | null {
  const first = readStringPiece(tokens, start, constStrs)
  if (!first) return null
  let value = first.value
  let i = first.next
  while (isPunct(tokens[i], "+")) {
    const piece = readStringPiece(tokens, i + 1, constStrs)
    if (piece) {
      value += piece.value
      i = piece.next
    } else {
      const next = skipOperand(tokens, i + 1)
      if (next === i + 1) break
      value += "$VAR"
      i = next
    }
  }
  return { value, next: i }
}

function evalStringArray(tokens: Tok[], start: number, constStrs: Map<string, string>): { items: string[]; next: number } | null {
  if (!isPunct(tokens[start], "[")) return null
  const { inner, after } = sliceInside(tokens, start, "[", "]")
  const items: string[] = []
  let i = 0
  while (i < inner.length) {
    const expr = evalStringExpr(inner, i, constStrs)
    if (!expr) return null
    items.push(expr.value)
    i = expr.next
    if (isPunct(inner[i], ",")) i++
    else if (i < inner.length) return null
  }
  return items.length ? { items, next: after } : null
}

function joinArgv(items: string[]): string {
  return items.map((s) => (/[\s|&;<>()"']/.test(s) ? `'${s.replace(/'/g, "'\\''")}'` : s)).join(" ")
}

function splitTopArgs(tokens: Tok[]): Tok[][] {
  const args: Tok[][] = []
  let cur: Tok[] = []
  let depth = 0
  for (const t of tokens) {
    if (t.kind === "punct" && (t.value === "(" || t.value === "[" || t.value === "{")) depth++
    else if (t.kind === "punct" && (t.value === ")" || t.value === "]" || t.value === "}")) depth = Math.max(0, depth - 1)
    if (depth === 0 && isPunct(t, ",")) {
      args.push(cur)
      cur = []
    } else {
      cur.push(t)
    }
  }
  if (cur.length) args.push(cur)
  return args
}

function isBoolTrue(tokens: Tok[], start: number, constBools: Map<string, boolean>): boolean {
  const t = tokens[start]
  if (!t) return false
  if (isId(t, "true")) return true
  if (isPunct(t, "!") && tokens[start + 1]?.kind === "num" && tokens[start + 1]!.value === "0") return true
  if (t.kind === "id" && constBools.get(t.value) === true) return true
  return false
}

function objectHasForceTrue(tokens: Tok[], constBools: Map<string, boolean>, forceObjs: Set<string>): boolean {
  for (let i = 0; i < tokens.length; i++) {
    const prev = tokens[i - 1]
    const cur = tokens[i]!
    const next = tokens[i + 1]
    if (isPunct(cur, "...") && next?.kind === "id" && forceObjs.has(next.value)) return true
    const propStart = !prev || isPunct(prev, "{") || isPunct(prev, ",")
    if (!propStart) continue
    const isForceKey = isId(cur, "force") || (cur.kind === "str" && cur.value === "force")
    if (!isForceKey) continue
    if (isPunct(next, ":") && isBoolTrue(tokens, i + 2, constBools)) return true
    if (isId(cur, "force") && (!next || isPunct(next, ",") || isPunct(next, "}")) && constBools.get("force") === true) return true
  }
  return false
}

function callParenIndex(tokens: Tok[], afterName: number): number {
  if (isPunct(tokens[afterName], "(")) return afterName
  if (isPunct(tokens[afterName], "?.") && isPunct(tokens[afterName + 1], "(")) return afterName + 1
  return -1
}

export function inspectExecute(code: string, depth = 0): { commands: string[]; forceWorktree: boolean } {
  const { tokens } = lex(code)
  const constStrs = new Map<string, string>()
  const constBools = new Map<string, boolean>()
  const forceObjs = new Set<string>()
  const commands: string[] = []
  let forceWorktree = false

  const addCmd = (cmd: string) => {
    const trimmed = cmd.trim()
    if (trimmed && !commands.includes(trimmed)) commands.push(trimmed)
  }

  const collectBindings = (toks: Tok[]) => {
    for (let i = 0; i < toks.length; i++) {
      const t = toks[i]!
      if (t.kind === "tpl") {
        for (const p of t.parts) if ("expr" in p) collectBindings(p.expr)
        continue
      }
      if (!isId(t, "const") && !isId(t, "let") && !isId(t, "var")) continue
      const name = toks[i + 1]
      if (name?.kind !== "id" || !isPunct(toks[i + 2], "=")) continue
      const valIdx = i + 3
      const str = evalStringExpr(toks, valIdx, constStrs)
      if (str) {
        constStrs.set(name.value, str.value)
        continue
      }
      if (isBoolTrue(toks, valIdx, constBools)) {
        constBools.set(name.value, true)
        continue
      }
      if (isId(toks[valIdx], "false") || (isPunct(toks[valIdx], "!") && toks[valIdx + 1]?.kind === "num" && toks[valIdx + 1]!.value === "1")) {
        constBools.set(name.value, false)
        continue
      }
      if (isPunct(toks[valIdx], "{")) {
        const { inner } = sliceInside(toks, valIdx, "{", "}")
        if (objectHasForceTrue(inner, constBools, forceObjs)) forceObjs.add(name.value)
      }
    }
  }

  const scan = (toks: Tok[]) => {
    for (let i = 0; i < toks.length; i++) {
      const prev = toks[i - 1]
      const cur = toks[i]!
      const next = toks[i + 1]

      if (cur.kind === "tpl") {
        for (const p of cur.parts) if ("expr" in p) scan(p.expr)
        continue
      }

      // 1) Object literal keys: `command: "..."` (and shorthand `{ command }`) and nested `code: "..."` (e.g. automation action type "code").
      if (isPunct(prev, "{") || isPunct(prev, ",")) {
        const key = cur.kind === "id" || cur.kind === "str" ? cur.value : null
        if (key === "command") {
          if (isPunct(next, ":")) {
            const expr = evalStringExpr(toks, i + 2, constStrs)
            if (expr) addCmd(expr.value)
          } else if (cur.kind === "id" && (!next || isPunct(next, ",") || isPunct(next, "}")) && constStrs.has("command")) {
            addCmd(constStrs.get("command")!)
          }
        } else if (key === "code" && depth < 2) {
          let nested: string | null = null
          if (isPunct(next, ":")) nested = evalStringExpr(toks, i + 2, constStrs)?.value ?? null
          else if (cur.kind === "id" && (!next || isPunct(next, ",") || isPunct(next, "}")) && constStrs.has("code")) nested = constStrs.get("code")!
          if (nested) {
            const inner = inspectExecute(nested, depth + 1)
            for (const c of inner.commands) addCmd(c)
            if (inner.forceWorktree) forceWorktree = true
          }
        }
      }

      // 2) Tagged template shell call: `` $`...` `` / `` Bun.$`...` ``
      if (isId(cur, "$") && (next?.kind === "tpl" || next?.kind === "str")) {
        addCmd(next.kind === "str" ? next.value : renderTpl(next.parts, constStrs))
      }

      // 3) Call name via identifier or bracket string (`tools.shell(...)`, `tools["shell"](...)`, `worktree_remove(...)`)
      let callName: string | null = null
      let receiver: Tok | undefined
      let afterName = -1
      if (cur.kind === "id") {
        callName = cur.value
        afterName = i + 1
        if (isPunct(prev, ".") || isPunct(prev, "?.")) receiver = toks[i - 2]
      } else if (isPunct(cur, "[") && next?.kind === "str" && isPunct(toks[i + 2], "]")) {
        callName = next.value
        afterName = i + 3
        receiver = prev
      }
      if (!callName) continue
      const paren = callParenIndex(toks, afterName)
      if (paren < 0) continue

      const isShellCall =
        SHELL_CALLS.has(callName) ||
        (callName === "exec" && (!isPunct(prev, ".") && !isPunct(prev, "?.") || (receiver?.kind === "id" && EXEC_RECEIVERS.has(receiver.value))))
      if (isShellCall) {
        const { inner } = sliceInside(toks, paren, "(", ")")
        const args = splitTopArgs(inner)
        if (args.length) {
          const a0 = evalStringExpr(args[0]!, 0, constStrs)
          if (a0) {
            const a1 = args[1] ? evalStringArray(args[1], 0, constStrs) : null
            addCmd(a1 ? joinArgv([a0.value, ...a1.items]) : a0.value)
          } else {
            const arr = evalStringArray(args[0]!, 0, constStrs)
            if (arr) addCmd(joinArgv(arr.items))
          }
        }
      }

      if (callName === "worktree_remove") {
        const { inner } = sliceInside(toks, paren, "(", ")")
        const args = splitTopArgs(inner)
        for (const arg of args) {
          if (arg.length === 1 && arg[0]?.kind === "id" && forceObjs.has(arg[0].value)) forceWorktree = true
          else if (objectHasForceTrue(arg, constBools, forceObjs)) forceWorktree = true
        }
      }
    }
  }

  collectBindings(tokens)
  scan(tokens)
  return { commands, forceWorktree }
}

export function guardExecute(env: Env): Out | null {
  if (env.ev.toolName !== "execute") return null
  const code = String(env.ev.input?.code ?? "")
  if (!code.trim()) return null
  let advised: Out | null = null
  const note = (o: Out | null): Out | null => {
    if (!o) return null
    if (o.decision.outcome === "deny") return o
    if (o.ruleId && !advised) advised = o
    return null
  }
  const portDeny = note(guardPagePort({ ...env, ev: { ...env.ev, toolName: "mcp:browse:eval", input: { code } } }))
  if (portDeny) return portDeny
  const { commands, forceWorktree } = inspectExecute(code)
  for (const command of commands) {
    const shellEnv: Env = { ...env, ev: { ...env.ev, toolName: "shell", input: { command, cwd: env.ev.cwd } } }
    for (const guard of [guardShell, guardPagePort, guardPush, guardPrBody, guardWorktree]) {
      const denied = note(guard(shellEnv))
      if (denied) return denied
    }
  }
  if (forceWorktree) {
    const denied = note(hit(env, "destructive-git", FORCE_WORKTREE_MSG))
    if (denied) return denied
  }
  return advised
}
