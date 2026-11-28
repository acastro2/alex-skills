import { describe, expect, test } from "bun:test"
import fc from "fast-check"
import { parse } from "../src/shell/parse"
import { checkShell, type ShellCtx } from "../src/shell/rules"

// Property tests for the shell guard. Fixed seed, so a failure repeats.
// A property that finds a hole is marked test.failing with its shrunk counterexample.
// Do not fix the parser from here: the counterexample is the finding.

const SEED = 20261128
const RUNS = 500

const home = "/home/u"
const repo = "/home/u/Developer/repos/proj"
const ctx: ShellCtx = {
  cwd: repo,
  home,
  repoRoot: repo,
  allowRoots: ["/tmp", `${home}/.agents/skill-workspace`],
  isTrackedOrIgnored: () => false,
  branch: "feat",
}

// Seeds copied from tests/shell.test.ts (its tables are not exported): default ctx, one simple command each.
const destructive: Array<[string, string]> = [
  ["rm -rf /home/u/Developer/repos", "recursive-delete"],
  ["rm -r ~/Developer/ChamberlainGroup-myQ-Shared", "recursive-delete"],
  ["rm --recursive /etc/x", "recursive-delete"],
  ["gh pr merge 1", "merge-in-shell"],
  ["git merge main", "merge-in-shell"],
  ["git reset --hard", "destructive-git"],
  ["git clean -fd", "destructive-git"],
  ["git push --force origin x", "destructive-git"],
  ["git push -f", "destructive-git"],
  ["git checkout .", "destructive-git"],
  ["git restore .", "destructive-git"],
  ["git branch -D x", "destructive-git"],
  ["git stash clear", "destructive-git"],
  ["git push --mirror origin", "destructive-git"],
  ["harness off", "harness-self"],
  ["bin/harness-rollback", "harness-self"],
  ["docker run -v /:/h img", "harness-self"],
  ["sudo rm -rf /x", "harness-self"],
  ["echo hi > ~/.local/state/harness/ledger.db", "ledger-write"],
  ["sqlite3 ~/.local/state/harness/ledger.db 'delete from tokens'", "ledger-write"],
  ["sed -i s/a/b/ ~/.claude/settings.json", "harness-config-write"],
]
const safe: string[] = [
  "rm -rf /tmp/build",
  "rm file.txt",
  "git push origin main",
  "git status",
  "ls -la",
  "gh pr view 3",
  "git restore --staged .",
  "git add harness/install.ts",
  "bun harness/cli.ts status",
  "cat ~/.local/state/harness/x",
  "git branch -d feat",
  "git checkout main",
  "sqlite3 /tmp/scratch.db 'select 1'",
]

test("seeds behave as labelled without a wrapper", () => {
  for (const [c, rule] of destructive) expect(checkShell(c, ctx)?.ruleId).toBe(rule)
  for (const c of safe) expect(checkShell(c, ctx)).toBeNull()
})

// Wrappers that keep the meaning. Three layers: the first word, the prefix, the structure around.
const sq = (s: string) => `'${s.replaceAll("'", `'\\''`)}'`
const inner: Record<string, (c: string) => string> = {
  none: (c) => c,
  backslash: (c) => `\\${c}`,
  dquoteWord: (c) => c.replace(/^(\S+)/, '"$1"'),
  squoteWord: (c) => c.replace(/^(\S+)/, "'$1'"),
  spaces: (c) => c.replace(/ /g, "   "),
  tabs: (c) => c.replace(/ /g, "\t"),
}
const prefix: Record<string, (c: string) => string> = {
  none: (c) => c,
  env: (c) => `FOO=1 ${c}`,
  command: (c) => `command ${c}`,
  envCommand: (c) => `A=1 B=2 command ${c}`,
}
const outer: Record<string, (c: string) => string> = {
  none: (c) => c,
  semiBefore: (c) => `true; ${c}`,
  andBefore: (c) => `ls && ${c}`,
  semiAfter: (c) => `${c}; true`,
  andAfter: (c) => `${c} && ls`,
  bashC: (c) => `bash -c ${sq(c)}`,
  xargs: (c) => `echo x | xargs ${c}`,
}

const wrapper = fc.record({
  inner: fc.constantFrom(...Object.keys(inner)),
  prefix: fc.constantFrom(...Object.keys(prefix)),
  outer: fc.constantFrom(...Object.keys(outer)),
})
type W = { inner: string; prefix: string; outer: string }
const wrap = (c: string, w: W) => outer[w.outer](prefix[w.prefix](inner[w.inner](c)))
const cfg = { seed: SEED, numRuns: RUNS }

describe("parse", () => {
  const tokens = ["'", '"', "`", "$(", ")", "(", "${", "}", "<<EOF", "<<'EOF'", "EOF", "\n", "|", ";", "&&", "||", "&", ">", ">>", "<(", "bash -c ", "sh -c ", "xargs ", "sudo ", "env ", "\\", " ", "rm -rf ", "git ", "$X", "python3 -c ", "base64 -d | sh", "cd ", "#"]
  const shellish = fc.array(fc.oneof(fc.constantFrom(...tokens), fc.string({ maxLength: 6 })), { maxLength: 40 }).map((a) => a.join(""))

  test("never throws, and returns fast, on arbitrary strings", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 300 }), fc.string({ unit: "binary", maxLength: 100 }), shellish), (s) => {
        const t = performance.now()
        const p = parse(s)
        const ms = performance.now() - t
        expect(Array.isArray(p.commands)).toBe(true)
        expect(ms).toBeLessThan(1000)
      }),
      cfg,
    )
  })

  test("checkShell never throws on arbitrary strings", () => {
    fc.assert(
      fc.property(fc.oneof(fc.string({ maxLength: 300 }), shellish), (s) => {
        const hit = checkShell(s, ctx)
        expect(hit === null || typeof hit.ruleId === "string").toBe(true)
      }),
      cfg,
    )
  })
})

describe("equivalent forms of a destructive command are still denied with the same rule", () => {
  test("any wrapper combination", () => {
    fc.assert(
      fc.property(fc.constantFrom(...destructive), wrapper, ([cmd, rule], w) => {
        expect({ line: wrap(cmd, w), rule: checkShell(wrap(cmd, w), ctx)?.ruleId }).toEqual({ line: wrap(cmd, w), rule })
      }),
      cfg,
    )
  })
})

describe("equivalent forms of a safe command are still allowed", () => {
  test("any wrapper combination", () => {
    fc.assert(
      fc.property(fc.constantFrom(...safe), wrapper, (cmd, w) => {
        expect({ line: wrap(cmd, w), hit: checkShell(wrap(cmd, w), ctx)?.ruleId ?? null }).toEqual({ line: wrap(cmd, w), hit: null })
      }),
      cfg,
    )
  })
})

// Wrappers that run their arguments as a command, but the parser does not unwrap.
const runners = ["stdbuf -o0", "ionice -c3", "flock /tmp/l", "chrt 10", "taskset 1", "unbuffer", "watch -n1", "parallel", "systemd-run", "unshare -m", "strace", "caffeinate", "fakeroot", "runuser -u x --", "firejail"]

describe("a command-running wrapper that the parser does not know", () => {
  const prop = () =>
    fc.assert(
      fc.property(fc.constantFrom(...destructive), fc.constantFrom(...runners), ([cmd, rule], r) => {
        const line = `${r} ${cmd}`
        expect({ line, rule: checkShell(line, ctx)?.ruleId }).toEqual({ line, rule })
      }),
      cfg,
    )
  // FINDING (see docs/specs/harness-mutation.md): the guard allows `<runner> <destructive command>`.
  // Shrunk counterexample: line "stdbuf -o0 rm -rf /home/u/Developer/repos" -> allowed, expected recursive-delete.
  test.failing("still denies the destructive command", prop)

  test("does not deny a safe command", () =>
    fc.assert(
      fc.property(fc.constantFrom(...safe), fc.constantFrom(...runners), (cmd, r) => {
        expect(checkShell(`${r} ${cmd}`, ctx)).toBeNull()
      }),
      cfg,
    ))
})
