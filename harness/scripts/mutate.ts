// Mutation driver for the shell guard. Applies one mutant at a time to a temp copy of the
// harness and runs the guard tests. A survivor is a hole in the tests.
// Why not ub-mode `mutator`: its venv has no `mutator` module here, and it does not drive Bun/TS tests of a subprocess entry (guard-lite.ts).
// Usage: bun scripts/mutate.ts [--scan] [--json] [files...]   (default: src/shell/rules.ts src/shell/parse.ts)
import { cpSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync, existsSync } from "node:fs"
import { join, resolve } from "node:path"

const root = resolve(import.meta.dir, "..")
const TEST_CMD = ["bun", "test", "tests/shell.test.ts", "tests/guard-lite.test.ts", "tests/canary"]
const TIMEOUT_MS = 30_000

export type Mutant = { file: string; line: number; col: number; op: string; from: string; to: string; start: number; end: number; text: string }

/** Replace strings, template literals, regex literals and comments with spaces, keeping offsets. */
export function mask(src: string): { code: string; regex: Array<[number, number]> } {
  const out = src.split("")
  const regex: Array<[number, number]> = []
  const blank = (a: number, b: number) => {
    for (let k = a; k < b; k++) if (out[k] !== "\n") out[k] = " "
  }
  let prevSig = ""
  let prevWord = ""
  let i = 0
  while (i < src.length) {
    const c = src[i]
    const n = src[i + 1]
    if (c === "/" && n === "/") {
      const e = src.indexOf("\n", i)
      const end = e < 0 ? src.length : e
      blank(i, end)
      i = end
      continue
    }
    if (c === "/" && n === "*") {
      const e = src.indexOf("*/", i + 2)
      const end = e < 0 ? src.length : e + 2
      blank(i, end)
      i = end
      continue
    }
    if (c === '"' || c === "'" || c === "`") {
      let j = i + 1
      while (j < src.length && src[j] !== c) j += src[j] === "\\" ? 2 : 1
      blank(i, j + 1)
      i = j + 1
      prevSig = "x"
      prevWord = ""
      continue
    }
    if (c === "/" && (prevSig === "" || "(,=:[!&|?{};+-*%<>~^".includes(prevSig) || prevWord === "return")) {
      let j = i + 1
      let cls = false
      while (j < src.length && src[j] !== "\n") {
        if (src[j] === "\\") j += 2
        else {
          if (src[j] === "[") cls = true
          else if (src[j] === "]") cls = false
          else if (src[j] === "/" && !cls) break
          j++
        }
      }
      j++
      while (/[a-z]/.test(src[j] ?? "")) j++
      regex.push([i, j])
      blank(i, j)
      i = j
      prevSig = "x"
      prevWord = ""
      continue
    }
    if (/\s/.test(c)) {
      i++
      continue
    }
    if (/[A-Za-z_$]/.test(c)) {
      let j = i
      while (/[\w$]/.test(src[j] ?? "")) j++
      prevWord = src.slice(i, j)
      prevSig = "x"
      i = j
      continue
    }
    if (/\d/.test(c)) {
      while (/[\w.]/.test(src[i] ?? "")) i++
      prevSig = "x"
      prevWord = ""
      continue
    }
    prevSig = c
    prevWord = ""
    i++
  }
  return { code: out.join(""), regex }
}

export function generate(file: string, src: string): Mutant[] {
  const { code, regex } = mask(src)
  const lineStarts = [0]
  for (let k = 0; k < src.length; k++) if (src[k] === "\n") lineStarts.push(k + 1)
  const pos = (off: number) => {
    let lo = 0
    let hi = lineStarts.length - 1
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1
      if (lineStarts[mid] <= off) lo = mid
      else hi = mid - 1
    }
    return { line: lo + 1, col: off - lineStarts[lo] + 1 }
  }
  const out: Mutant[] = []
  const add = (op: string, start: number, end: number, to: string) => {
    const from = src.slice(start, end)
    const { line, col } = pos(start)
    out.push({ file, line, col, op, from, to, start, end, text: src.slice(0, start) + to + src.slice(end) })
  }
  const scan = (re: RegExp, f: (m: RegExpExecArray) => void) => {
    for (const m of code.matchAll(re)) f(m as RegExpExecArray)
  }
  scan(/===|!==|==(?!=)|!=(?!=)/g, (m) => {
    const t = m[0]
    add("flip-eq", m.index!, m.index! + t.length, { "===": "!==", "!==": "===", "==": "!=", "!=": "==" }[t]!)
  })
  scan(/(?<![<>=!])(<=|>=|<|>)(?![=<>])/g, (m) => {
    const t = m[1]
    // skip arrows and generics-looking angle brackets
    const next = code.slice(m.index! + t.length, m.index! + t.length + 1)
    if (/[A-Za-z_]/.test(next) && /[A-Za-z_]/.test(code[m.index! - 1] ?? "")) return
    add("boundary", m.index!, m.index! + t.length, { "<": "<=", "<=": "<", ">": ">=", ">=": ">" }[t]!)
  })
  scan(/&&|\|\|/g, (m) => add("flip-logic", m.index!, m.index! + 2, m[0] === "&&" ? "||" : "&&"))
  scan(/\b(true|false)\b/g, (m) => add("flip-bool", m.index!, m.index! + m[0].length, m[0] === "true" ? "false" : "true"))
  scan(/\breturn\b(?!\s*[;}\n])[^\n;]*(;|(?=\n))/g, (m) => {
    const body = m[0]
    if (/[({\[,&|?:+]\s*$/.test(body.replace(/;$/, ""))) return
    add("drop-return", m.index!, m.index! + body.length, "return" + (body.endsWith(";") ? ";" : ""))
  })
  scan(/\.test\(/g, (m) => {
    const dot = m.index!
    const lit = regex.find(([, e]) => e === dot)
    let start: number
    if (lit) start = lit[0]
    else {
      const id = /[A-Za-z_$][\w$.]*$/.exec(code.slice(0, dot))
      if (!id) return
      start = dot - id[0].length
    }
    add("negate-regex", start, start, "!")
  })
  // Non-empty single-line array literal after = : ( , or return -> []
  for (const m of code.matchAll(/(?<=[=:(,]\s*|\breturn\s+)\[([^\[\]\n]+)\](?=\s*[,;)\n}]|\s*as\b)/g)) {
    add("empty-array", m.index!, m.index! + m[0].length, "[]")
  }
  return out.sort((a, b) => a.start - b.start)
}

function validSyntax(text: string): boolean {
  try {
    new Bun.Transpiler({ loader: "ts" }).transformSync(text)
    return true
  } catch {
    return false
  }
}

function diff(m: Mutant): string {
  const lines = m.text.split("\n")
  const orig = readFileSync(join(root, m.file), "utf8").split("\n")
  return `-${orig[m.line - 1].trim()}\n+${lines[m.line - 1].trim()}`
}

function prepare(): string {
  const dir = join("/tmp/opencode", `mutate-${process.pid}`)
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true })
  for (const d of ["src", "tests", "guard-lite.ts", "package.json"]) if (existsSync(join(root, d))) cpSync(join(root, d), join(dir, d), { recursive: true })
  if (existsSync(join(root, "node_modules"))) symlinkSync(join(root, "node_modules"), join(dir, "node_modules"))
  return dir
}

function runTests(dir: string): { code: number; timedOut: boolean } {
  const r = Bun.spawnSync(TEST_CMD, { cwd: dir, stdout: "ignore", stderr: "ignore", timeout: TIMEOUT_MS, killSignal: "SIGKILL" })
  return { code: r.exitCode ?? 1, timedOut: r.exitedDueToTimeout === true }
}

if (import.meta.main) {
  const args = process.argv.slice(2)
  const scanOnly = args.includes("--scan")
  const json = args.includes("--json")
  const files = args.filter((a) => !a.startsWith("--"))
  if (files.length === 0) files.push("src/shell/rules.ts", "src/shell/parse.ts")

  const all: Mutant[] = []
  let invalid = 0
  for (const f of files) {
    const src = readFileSync(join(root, f), "utf8")
    for (const m of generate(f, src)) {
      if (m.text === src || !validSyntax(m.text)) invalid++
      else all.push(m)
    }
  }
  if (scanOnly) {
    console.log(`${all.length} valid mutants, ${invalid} discarded (invalid syntax)`)
    process.exit(0)
  }

  const dir = prepare()
  const base = runTests(dir)
  if (base.code !== 0) {
    console.error("baseline tests fail; abort")
    process.exit(2)
  }
  let killed = 0
  const survivors: Array<Mutant & { d: string }> = []
  const byOp: Record<string, { n: number; k: number }> = {}
  for (const m of all) {
    const target = join(dir, m.file)
    const orig = readFileSync(join(root, m.file), "utf8")
    writeFileSync(target, m.text)
    const r = runTests(dir)
    writeFileSync(target, orig)
    const o = (byOp[m.op] ??= { n: 0, k: 0 })
    o.n++
    if (r.code !== 0) {
      killed++
      o.k++
    } else survivors.push({ ...m, d: diff(m) })
  }
  rmSync(dir, { recursive: true, force: true })
  const score = all.length ? (killed / all.length) * 100 : 100
  const report = {
    files,
    mutants: all.length,
    discardedInvalid: invalid,
    killed,
    survived: survivors.length,
    score: Number(score.toFixed(1)),
    byOp,
    survivors: survivors.map(({ file, line, col, op, d }) => ({ at: `${file}:${line}:${col}`, op, diff: d })),
  }
  if (json) console.log(JSON.stringify(report, null, 2))
  else {
    console.log(`mutants ${report.mutants}  killed ${killed}  survived ${survivors.length}  score ${report.score}%  (discarded ${invalid} invalid)`)
    for (const [op, v] of Object.entries(byOp)) console.log(`  ${op}: ${v.k}/${v.n}`)
    for (const s of report.survivors) console.log(`\n${s.at} [${s.op}]\n${s.diff}`)
  }
}
