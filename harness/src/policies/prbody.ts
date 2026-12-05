// pr-body: a PR body is written only after the writer read the PR description standards in this session.
// 26 of 48 sessions that ran `gh pr create` (2026-11-13 to 12-04) never read them, and the bodies showed it.
import { readFileSync, statSync } from "node:fs"
import { basename, relative, resolve } from "node:path"
import { cdDir } from "../proof/gate.ts"
import { INTERP_CODE, parse } from "../shell/parse.ts"
import { hit, q1, type Env, type Out } from "./util.ts"

export const PR_BODY_MSG =
  "PR body: read ~/.agents/skills/coding/references/pr-description.md in full first, and follow it (template, diagrams, --body-file, render check). Then run this command again."

const BODY_FLAG = /^(?:--body(?:-file)?|-b|-F)(?:=|$)/
const BODY_FILE_FLAG = /^(?:--body-file|-F)(?:=|$)/
const MAX_BODY_BYTES = 65_536
// A body written in the same command with the standard sections counts as read standards. `--draft`, a mermaid fence or the text `voice_check.py` alone do not: they are easy to add without reading (Alex, 2026-12-05).
const WHY_SECTION = /^##\s+Why\b[^\n]*\n+(?!##)\S/im
const PROOF_SECTION = /^##\s+(?:Proof|How\s+(?:it|the\s+safety|this)\s+was\s+(?:proven|tested))\b[^\n]*\n+(?!##)\S/im
const DETAIL_SECTION = /^##\s+(?:What|Proof|Before|The\s+fix|How\s+(?:it|the\s+safety|this)\s+was\s+(?:proven|tested))\b[^\n]*\n+(?!##)\S/im
const NONEMPTY_H2 = /^##\s+\S[^\n]*\n+(?!##)\S/gm
const hasStructuredBody = (text: string) =>
  (WHY_SECTION.test(text) && DETAIL_SECTION.test(text)) ||
  (PROOF_SECTION.test(text) && (text.match(NONEMPTY_H2)?.length ?? 0) >= 3)

const ASSIGN_WORD = /^([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s
const DECLARE_WORDS = new Set(["export", "declare", "typeset", "local", "readonly"])
const DEST_LAST_PROGS = new Set(["cp", "mv", "ln", "install", "rsync"])
const SHELL_INTERPS = new Set(["sh", "bash", "zsh", "dash", "ksh"])
const TIMEOUT_VAL_FLAGS = new Set(["-k", "-s", "--kill-after", "--signal"])

interface Redir {
  op: string
  target: string
  fd: string
}

interface Seg {
  words: string[]
  redirs: Redir[]
  heredocs: string[]
  dir: string
  pipedFrom: Seg | null
}

type SameLineState = { kind: "heredoc"; body: string } | { kind: "other" } | null

function bodyFileArg(c: string[]): string | null {
  for (let i = 1; i < c.length; i++) {
    const a = c[i]!
    if (a === "--body-file" || a === "-F") return c[i + 1] ?? null
    if (a.startsWith("--body-file=")) return a.slice("--body-file=".length)
    if (a.startsWith("-F=")) return a.slice(3)
  }
  return null
}

function normPath(raw: string, dir: string): string {
  const s = raw.replace(/\$\{([A-Za-z_][A-Za-z0-9_]*)\}/g, "$$$1")
  if (!s || s === "-") return s
  if (/[$`]/.test(s)) return s.replace(/\/+/g, "/")
  const home = process.env.HOME ?? ""
  const expanded = s === "~" || s.startsWith("~/") ? home + s.slice(1) : s
  return resolve(dir, expanded)
}

function unwrapWords(words: string[]): string[] {
  let i = 0
  while (i < words.length && ASSIGN_WORD.test(words[i]!)) i++
  while (i < words.length) {
    const w = basename(words[i]!)
    if (w === "command" || w === "exec" || w === "nohup") {
      i++
      while (i < words.length && words[i]!.startsWith("-")) i++
    } else if (w === "env") {
      i++
      while (i < words.length && (words[i]!.startsWith("-") || ASSIGN_WORD.test(words[i]!))) i++
    } else if (w === "timeout") {
      i++
      while (i < words.length && words[i]!.startsWith("-")) {
        if (TIMEOUT_VAL_FLAGS.has(words[i]!)) i++
        i++
      }
      if (i < words.length) i++ // duration
    } else if (w === "nice") {
      i++
      if (words[i] === "-n") i += 2
      else if (words[i]?.startsWith("-")) i++
    } else {
      break
    }
  }
  return words.slice(i)
}

function skipBalancedParens(s: string, open: number): number {
  let depth = 0
  let i = open
  while (i < s.length) {
    const c = s[i]!
    if (c === "\\") {
      i += 2
      continue
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1)
      i = end < 0 ? s.length : end + 1
      continue
    }
    if (c === '"') {
      i++
      while (i < s.length && s[i] !== '"') {
        if (s[i] === "\\") i += 2
        else i++
      }
      if (i < s.length) i++
      continue
    }
    if (c === "(") depth++
    else if (c === ")") {
      depth--
      if (depth === 0) return i + 1
    }
    i++
  }
  return i
}

// Scan top-level shell commands and attach heredoc bodies to the command that opened each <<.
function scanSegments(command: string, initialDir: string): Seg[] {
  const vars = new Map<string, string>()
  let dir = initialDir
  const dirStack: string[] = []
  const segs: Seg[] = []
  const pendingHeredocs: Array<{ seg: Seg; delim: string; stripTabs: boolean }> = []
  let curSeg: Seg = { words: [], redirs: [], heredocs: [], dir, pipedFrom: null }
  let prevPipe: Seg | null = null
  let cur = ""
  let inWord = false
  let pendingRedir: null | { kind: "out" | "in" | "here" | "heredoc" | "dup"; op: string; fd: string; stripTabs?: boolean } = null

  const flushWord = () => {
    if (!inWord) return
    const w = cur
    cur = ""
    inWord = false
    const r = pendingRedir
    pendingRedir = null
    if (!r) {
      curSeg.words.push(w)
    } else if (r.kind === "heredoc") {
      pendingHeredocs.push({ seg: curSeg, delim: w, stripTabs: !!r.stripTabs })
    } else if (r.kind === "out") {
      curSeg.redirs.push({ op: r.op, target: w, fd: r.fd })
    } else if (r.kind === "dup" && r.fd === "" && !/^(\d+|-)$/.test(w)) {
      curSeg.redirs.push({ op: r.op, target: w, fd: "&" })
    }
  }

  const endSeg = (isPipe: boolean) => {
    flushWord()
    const hasContent =
      curSeg.words.length > 0 ||
      curSeg.redirs.length > 0 ||
      curSeg.heredocs.length > 0 ||
      pendingHeredocs.some((h) => h.seg === curSeg)
    if (hasContent) {
      curSeg.pipedFrom = prevPipe
      curSeg.dir = dir
      let k = 0
      const isDecl = DECLARE_WORDS.has(curSeg.words[0] ?? "")
      if (isDecl) {
        k = 1
        while (k < curSeg.words.length && curSeg.words[k]!.startsWith("-")) k++
      }
      if (k < curSeg.words.length && curSeg.words.slice(k).every((w) => ASSIGN_WORD.test(w))) {
        for (; k < curSeg.words.length; k++) {
          const m = ASSIGN_WORD.exec(curSeg.words[k]!)
          if (!m) continue
          const [, name, val] = m
          if (!val!.includes("$(") && !val!.includes("`")) vars.set(name!, val!)
          else vars.delete(name!)
        }
      } else if (curSeg.words[0] === "cd") {
        const target = curSeg.words[1]
        const home = process.env.HOME ?? ""
        if (!target) {
          dir = home || "/"
        } else if (target.startsWith("-") || /[$`]/.test(target)) {
          dir = `/__unknown_cd_${segs.length}`
        } else {
          const exp = target === "~" || target.startsWith("~/") ? home + target.slice(1) : target
          dir = resolve(dir, exp)
        }
      }
      segs.push(curSeg)
      prevPipe = isPipe ? curSeg : null
    } else if (!isPipe) {
      prevPipe = null
    }
    curSeg = { words: [], redirs: [], heredocs: [], dir, pipedFrom: null }
  }

  const expandVar = (i: number): number => {
    if (pendingRedir?.kind === "heredoc") {
      cur += "$"
      inWord = true
      return i + 1
    }
    if (command[i + 1] === "(") {
      const next = skipBalancedParens(command, i + 1)
      cur += command.slice(i, next)
      inWord = true
      return next
    }
    const m = /^\$(?:\{([A-Za-z_][A-Za-z0-9_]*)\}|([A-Za-z_][A-Za-z0-9_]*))/.exec(command.slice(i, i + 128))
    if (m) {
      const name = (m[1] ?? m[2])!
      cur += vars.has(name) ? vars.get(name)! : m[0]
      inWord = true
      return i + m[0].length
    }
    cur += "$"
    inWord = true
    return i + 1
  }

  const takeFd = (): string => {
    if (inWord && /^\d+$/.test(cur)) {
      const fd = cur
      cur = ""
      inWord = false
      return fd
    }
    flushWord()
    return ""
  }

  const n = command.length
  let i = 0
  while (i < n) {
    const c = command[i]!
    if (c === "'") {
      inWord = true
      i++
      while (i < n && command[i] !== "'") cur += command[i++]
      if (i < n) i++
    } else if (c === '"') {
      inWord = true
      i++
      while (i < n && command[i] !== '"') {
        if (command[i] === "\\" && i + 1 < n) {
          const nx = command[i + 1]!
          if (nx === "\n") {
            i += 2
          } else if (nx === '"' || nx === "\\" || nx === "$" || nx === "`") {
            cur += nx
            i += 2
          } else {
            cur += "\\" + nx
            i += 2
          }
        } else if (command[i] === "$") {
          i = expandVar(i)
        } else {
          cur += command[i++]
        }
      }
      if (i < n) i++
    } else if (c === "\\") {
      if (command[i + 1] === "\n") {
        i += 2
      } else if (i + 1 < n) {
        cur += command[i + 1]
        inWord = true
        i += 2
      } else {
        i++
      }
    } else if (c === "`") {
      inWord = true
      cur += c
      i++
      while (i < n && command[i] !== "`") {
        if (command[i] === "\\" && i + 1 < n) {
          cur += command.slice(i, i + 2)
          i += 2
        } else {
          cur += command[i++]
        }
      }
      if (i < n) cur += command[i++]
    } else if (c === "$") {
      i = expandVar(i)
    } else if (c === "#" && !inWord) {
      while (i < n && command[i] !== "\n") i++
    } else if (c === " " || c === "\t" || c === "\r") {
      flushWord()
      i++
    } else if (c === "\n") {
      endSeg(false)
      i++
      while (pendingHeredocs.length) {
        const h = pendingHeredocs.shift()!
        const lines: string[] = []
        while (i < n) {
          let e = command.indexOf("\n", i)
          if (e < 0) e = n
          const l = command.slice(i, e).replace(/\r$/, "")
          i = e + 1
          if (l === h.delim || (h.stripTabs && l.replace(/^\t+/, "") === h.delim)) break
          lines.push(h.stripTabs ? l.replace(/^\t+/, "") : l)
        }
        h.seg.heredocs.push(lines.join("\n"))
      }
    } else if (c === ";") {
      endSeg(false)
      i++
    } else if (c === "(") {
      endSeg(false)
      dirStack.push(dir)
      i++
    } else if (c === ")") {
      endSeg(false)
      if (dirStack.length) dir = dirStack.pop()!
      i++
    } else if (c === "|") {
      if (command[i + 1] === "|") {
        endSeg(false)
        i += 2
      } else {
        endSeg(true)
        i += command[i + 1] === "&" ? 2 : 1
      }
    } else if (c === "&") {
      if (command[i + 1] === ">") {
        flushWord()
        const append = command[i + 2] === ">"
        pendingRedir = { kind: "out", op: append ? "&>>" : "&>", fd: "&" }
        i += append ? 3 : 2
      } else {
        endSeg(false)
        i += command[i + 1] === "&" ? 2 : 1
      }
    } else if (c === ">") {
      const fd = takeFd()
      if (command[i + 1] === "&") {
        pendingRedir = { kind: "dup", op: ">&", fd }
        i += 2
      } else if (command[i + 1] === ">" || command[i + 1] === "|") {
        pendingRedir = { kind: "out", op: ">" + command[i + 1], fd }
        i += 2
      } else {
        pendingRedir = { kind: "out", op: ">", fd }
        i++
      }
    } else if (c === "<") {
      const fd = takeFd()
      if (command.startsWith("<<<", i)) {
        pendingRedir = { kind: "here", op: "<<<", fd }
        i += 3
      } else if (command.startsWith("<<-", i)) {
        pendingRedir = { kind: "heredoc", op: "<<-", fd, stripTabs: true }
        i += 3
      } else if (command.startsWith("<<", i)) {
        pendingRedir = { kind: "heredoc", op: "<<", fd, stripTabs: false }
        i += 2
      } else if (command[i + 1] === "&") {
        pendingRedir = { kind: "in", op: "<&", fd }
        i += 2
      } else {
        pendingRedir = { kind: "in", op: "<", fd }
        i++
      }
    } else {
      cur += c
      inWord = true
      i++
    }
  }
  endSeg(false)
  return segs
}

function isPureCatHeredoc(seg: Seg | null): boolean {
  if (!seg || seg.heredocs.length !== 1) return false
  const cmd = unwrapWords(seg.words)
  if (basename(cmd[0] ?? "") !== "cat") return false
  const args = cmd.slice(1)
  return args.every((a) => a === "-" || a === "--")
}

function teeTargets(args: string[]): { append: boolean; files: string[] } {
  let append = false
  let dd = false
  const files: string[] = []
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (dd) {
      files.push(a)
      continue
    }
    if (a === "--") {
      dd = true
      continue
    }
    if (a === "--append" || /^-[A-Za-z]*a[A-Za-z]*$/.test(a)) {
      append = true
      continue
    }
    if (a === "--output-error") {
      i++
      continue
    }
    if (a.startsWith("-") && a.length > 1) continue
    files.push(a)
  }
  return { append, files }
}

function isReadOnlyVoiceCheck(prog: string, args: string[], seg: Seg): boolean {
  if (!/^python[\d.]*$/.test(prog) || seg.heredocs.length > 0 || seg.redirs.some((r) => r.target !== "/dev/null")) return false
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!
    if (a === "-c" || a === "-m" || a === "-") return false
    if (a === "-W" || a === "-X") {
      i++
      continue
    }
    if (a.startsWith("-")) continue
    return basename(a) === "voice_check.py"
  }
  return false
}

// Track writes to paths before each `gh pr` command on the same line.
function scanGhBodyFileStates(command: string, cwd?: string): SameLineState[] {
  const segs = scanSegments(command, cwd ?? "/")
  const fileState = new Map<string, { kind: "heredoc"; body: string; seq: number } | { kind: "other"; seq: number }>()
  const interpWrites: Array<{ seq: number; dir: string; text: string; argKeys: Set<string> }> = []
  const ghStates: SameLineState[] = []

  for (let seq = 0; seq < segs.length; seq++) {
    const seg = segs[seq]!
    const cmd = unwrapWords(seg.words)
    const prog = cmd[0] ? basename(cmd[0]) : ""
    const args = cmd.slice(1)

    if (prog === "gh") {
      const pos = args.filter((a, i, all) => !a.startsWith("-") && !["-R", "--repo"].includes(all[i - 1] ?? ""))
      if (pos[0] === "pr" && (pos[1] === "create" || (pos[1] === "edit" && args.some((a) => BODY_FLAG.test(a))))) {
        const rawF = bodyFileArg(cmd)
        if (rawF === "-") {
          if (seg.heredocs.length > 0) {
            ghStates.push({ kind: "heredoc", body: seg.heredocs[seg.heredocs.length - 1]! })
          } else if (isPureCatHeredoc(seg.pipedFrom) && seg.pipedFrom!.redirs.every((r) => r.fd === "2" || r.target === "/dev/null")) {
            ghStates.push({ kind: "heredoc", body: seg.pipedFrom!.heredocs[0]! })
          } else {
            ghStates.push({ kind: "other" })
          }
        } else if (rawF) {
          const key = normPath(rawF, seg.dir)
          const entry = fileState.get(key)
          const relFrom = (d: string) => (/[$`]/.test(key) ? null : relative(d, key))
          const touchedByInterp = interpWrites.some((iw) => {
            if (iw.seq <= (entry?.seq ?? -1)) return false
            if (iw.argKeys.has(key) || iw.text.includes(key) || iw.text.includes(rawF)) return true
            const rel = relFrom(iw.dir)
            return !!rel && !rel.startsWith("..") && iw.text.includes(rel)
          })
          if (touchedByInterp) ghStates.push({ kind: "other" })
          else if (entry?.kind === "heredoc") ghStates.push({ kind: "heredoc", body: entry.body })
          else if (entry?.kind === "other") ghStates.push({ kind: "other" })
          else ghStates.push(null)
        } else {
          ghStates.push(null)
        }
        continue
      }
    }

    const stdoutRedirs = seg.redirs.filter((r) => (r.fd === "" || r.fd === "1" || r.fd === "&") && r.target !== "/dev/null")
    const otherRedirs = seg.redirs.filter((r) => r.target !== "/dev/null" && !stdoutRedirs.includes(r))

    // 1. Clean heredoc write via `cat > path <<EOF` / `cat >| path <<EOF` / `cat <<EOF > path`
    if (isPureCatHeredoc(seg) && stdoutRedirs.length === 1 && (stdoutRedirs[0]!.op === ">" || stdoutRedirs[0]!.op === ">|")) {
      fileState.set(normPath(stdoutRedirs[0]!.target, seg.dir), { kind: "heredoc", body: seg.heredocs[0]!, seq })
      for (const r of otherRedirs) fileState.set(normPath(r.target, seg.dir), { kind: "other", seq })
      continue
    }

    // 2. Clean heredoc write via `tee path <<EOF` or `cat <<EOF | tee path` (without -a/--append)
    if (prog === "tee") {
      const { append, files } = teeTargets(args)
      const body =
        seg.heredocs.length === 1
          ? seg.heredocs[0]!
          : isPureCatHeredoc(seg.pipedFrom) && seg.pipedFrom!.redirs.every((r) => r.fd === "2" || r.target === "/dev/null")
            ? seg.pipedFrom!.heredocs[0]!
            : null
      if (!append && body !== null && files.length > 0) {
        for (const f of files) fileState.set(normPath(f, seg.dir), { kind: "heredoc", body, seq })
      } else {
        for (const f of files) fileState.set(normPath(f, seg.dir), { kind: "other", seq })
      }
      for (const r of seg.redirs) {
        if (r.target !== "/dev/null") fileState.set(normPath(r.target, seg.dir), { kind: "other", seq })
      }
      continue
    }

    // 3. Any other write (echo, printf, cp, mv, python, sed -i, >>, etc.) fails closed for that path.
    for (const r of seg.redirs) {
      if (r.target !== "/dev/null") fileState.set(normPath(r.target, seg.dir), { kind: "other", seq })
    }
    if (DEST_LAST_PROGS.has(prog)) {
      const ti = args.findIndex((a) => a === "-t" || a === "--target-directory")
      const tLong = args.find((a) => a.startsWith("--target-directory="))
      if (ti >= 0 && args[ti + 1]) fileState.set(normPath(args[ti + 1]!, seg.dir), { kind: "other", seq })
      else if (tLong) fileState.set(normPath(tLong.slice("--target-directory=".length), seg.dir), { kind: "other", seq })
      else {
        const pos = args.filter((a) => !(a.startsWith("-") && a.length > 1))
        if (pos.length) fileState.set(normPath(pos[pos.length - 1]!, seg.dir), { kind: "other", seq })
      }
    } else if (prog === "dd") {
      for (const a of args) if (a.startsWith("of=")) fileState.set(normPath(a.slice(3), seg.dir), { kind: "other", seq })
    } else if (prog === "curl" || prog === "wget") {
      const flag = prog === "curl" ? /^(?:-o|--output)$/ : /^(?:-O|--output-document)$/
      const joined = prog === "curl" ? /^(?:-o(.+)|--output=(.+))$/ : /^(?:-O(.+)|--output-document=(.+))$/
      args.forEach((a, k) => {
        const m = joined.exec(a)
        if (flag.test(a) && args[k + 1]) fileState.set(normPath(args[k + 1]!, seg.dir), { kind: "other", seq })
        else if (m) fileState.set(normPath((m[1] ?? m[2])!, seg.dir), { kind: "other", seq })
      })
    } else if (
      (prog === "sed" && args.some((a) => /^-[A-Za-z]*i/.test(a) || a.startsWith("--in-place"))) ||
      (prog === "perl" && args.some((a) => /^-[A-Za-z]*i/.test(a)))
    ) {
      for (const a of args) if (!(a.startsWith("-") && a.length > 1)) fileState.set(normPath(a, seg.dir), { kind: "other", seq })
    }
    if ((INTERP_CODE.test(prog) || SHELL_INTERPS.has(prog)) && !isReadOnlyVoiceCheck(prog, args, seg)) {
      const argKeys = new Set(args.map((a) => normPath(a, seg.dir)))
      interpWrites.push({ seq, dir: seg.dir, text: [...args, ...seg.heredocs].join("\n"), argKeys })
    }
  }
  return ghStates
}

function readStructuredBodyFile(fileArg: string, dir: string): boolean {
  if (!fileArg || fileArg === "-" || /[$`]/.test(fileArg)) return false
  const home = process.env.HOME ?? ""
  const expanded = fileArg === "~" || fileArg.startsWith("~/") ? home + fileArg.slice(1) : fileArg
  const full = resolve(dir, expanded)
  try {
    const st = statSync(full)
    if (!st.isFile() || st.size === 0 || st.size > MAX_BODY_BYTES) return false
    return hasStructuredBody(readFileSync(full, "utf8"))
  } catch {
    return false
  }
}

// gh pr create always writes a body; gh pr edit only with a body flag. Real commands only: text in a heredoc
// or a quoted string (a doc or a test that mentions `gh pr create`) is not a command.
export function writesPrBody(command: string, cwd?: string): boolean {
  const P = parse(command)
  let ghStates: SameLineState[] | null = null
  let ghIdx = 0
  for (const [n, c] of P.commands.entries()) {
    if (c[0] !== "gh") continue
    const pos = c.slice(1).filter((a, i, all) => !a.startsWith("-") && !["-R", "--repo"].includes(all[i - 1] ?? ""))
    if (pos[0] !== "pr") continue
    const isCreate = pos[1] === "create"
    const isEditBody = pos[1] === "edit" && c.some((a) => BODY_FLAG.test(a))
    if (!isCreate && !isEditBody) continue
    const idx = ghIdx++
    const hasBodyFile = c.some((a) => BODY_FILE_FLAG.test(a))
    if (hasBodyFile) {
      ghStates ??= scanGhBodyFileStates(command, cwd)
      const state = idx < ghStates.length ? ghStates[idx] : undefined
      if (state?.kind === "heredoc") {
        if (hasStructuredBody(state.body)) continue
        return true
      }
      if (state?.kind === "other") return true
      if (cwd) {
        const f = bodyFileArg(c)
        if (f && readStructuredBodyFile(f, cdDir(P.dirs[n], cwd))) continue
      }
    }
    return true
  }
  return false
}

// A read of the reference counts in any form: the read tool, or a shell cat/sed of the file.
function readStandards(env: Env): boolean {
  return !!q1(
    env.db,
    `select 1 as x from journal where session_id = ? and data_json is not null
       and json_extract(data_json, '$.tool') in ('read', 'shell') and data_json like '%references/pr-description.md%' limit 1`,
    env.ev.session,
  )
}

export function guardPrBody(env: Env): Out | null {
  const command = String(env.ev.input?.command ?? "")
  if (!command.includes("gh") || !writesPrBody(command, env.ev.cwd)) return null
  if (!env.ev.session || readStandards(env)) return null
  return hit(env, "pr-body", PR_BODY_MSG)
}
