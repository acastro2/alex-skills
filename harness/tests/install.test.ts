import { beforeEach, describe, expect, test } from "bun:test"
import { existsSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { MANIFEST } from "../src/manifest.ts"

const ROOT = join(import.meta.dir, "..")

const ORIGINAL = {
  model: "opus",
  hooks: { Stop: [{ hooks: [{ type: "command", command: "echo other-stop" }] }] },
}

let dir: string
let settings: string
let plugins: string

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "harness-install-"))
  settings = join(dir, "settings.json")
  plugins = join(dir, "plugins")
  writeFileSync(settings, JSON.stringify(ORIGINAL, null, 2) + "\n")
})

async function install(...flags: string[]) {
  const p = Bun.spawn(
    [process.execPath, "src/install.ts", ...flags, "--claude-settings", settings, "--opencode-plugins", plugins],
    // Own state dir: install.ts now writes the stable bun link there, never into the real ~/.local/state.
    { cwd: ROOT, stdout: "pipe", stderr: "pipe", env: { ...process.env, HARNESS_STATE_DIR: join(dir, "state") } },
  )
  const [stdout, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
  expect(code, stderr).toBe(0)
  return stdout
}

const read = () => JSON.parse(readFileSync(settings, "utf8"))
const harnessCommands = (s: any): string[] =>
  Object.values<any[]>(s.hooks).flatMap((groups) => groups.flatMap((g) => g.hooks.map((h: any) => h.command as string))).filter((c) => c.includes("--harness-id="))

describe("install", () => {
  test("adds every Claude manifest entry and keeps the other hook and key", async () => {
    await install()
    const s = read()
    expect(s.model).toBe("opus")
    expect(s.hooks.Stop[0]).toEqual(ORIGINAL.hooks.Stop[0])
    const claudeEntries = MANIFEST.filter((e) => e.tool === "claude")
    const cmds = harnessCommands(s)
    expect(cmds.length).toBe(claudeEntries.length)
    for (const e of claudeEntries) expect(cmds.some((c) => c.endsWith(`--harness-id=${e.id}`))).toBe(true)
    const guard = s.hooks.PreToolUse.find((g: any) => g.matcher === "Bash")
    expect(guard.hooks[0].command).toContain("guard-lite.ts")
    expect(s.hooks.PreToolUse.find((g: any) => g.matcher === "*").hooks[0].command).toContain("src/adapters/claude.ts tool.before")
  })

  test("a second install makes no change", async () => {
    await install()
    const before = readFileSync(settings, "utf8")
    const baks = readdirSync(dir).filter((f) => f.includes("harness-bak"))
    const out = await install()
    expect(readFileSync(settings, "utf8")).toBe(before)
    expect(readdirSync(dir).filter((f) => f.includes("harness-bak"))).toEqual(baks)
    expect(out).toContain("no change")
  })

  test("--dry-run prints a diff and writes nothing", async () => {
    const before = readFileSync(settings, "utf8")
    const out = await install("--dry-run")
    expect(readFileSync(settings, "utf8")).toBe(before)
    expect(existsSync(join(plugins, "harness.ts"))).toBe(false)
    expect(readdirSync(dir).filter((f) => f.includes("harness-bak"))).toEqual([])
    expect(out).toContain("+++")
    expect(out).toContain("--harness-id=claude-pre-tool")
  })

  test("writes a backup before the first change", async () => {
    await install()
    expect(readdirSync(dir).filter((f) => f.startsWith("settings.json.harness-bak-")).length).toBe(1)
  })

  test("writes the plugin file with an absolute re-export", async () => {
    await install()
    const text = readFileSync(join(plugins, "harness.ts"), "utf8")
    expect(text).toContain(JSON.stringify(join(ROOT, "src/adapters/opencode-plugin.ts")))
    expect(text).toContain("export { default } from")
  })

  test("--uninstall restores the original hooks and removes the plugin file", async () => {
    await install()
    await install("--uninstall")
    expect(read()).toEqual(ORIGINAL)
    expect(existsSync(join(plugins, "harness.ts"))).toBe(false)
  })
})

// Review 2026-11-27 (Blocker): hooks ran a versioned mise path (…/installs/bun/1.4.5/bin/bun). A `mise upgrade`
// removes it, Claude Code treats exit 127 as non-blocking, and every guard turns off silently.
describe("stable bun path", () => {
  test("hook commands run a stable bun link under the state dir, never the versioned path", async () => {
    const state = mkdtempSync(join(tmpdir(), "harness-state-"))
    const fakeBun = join(dir, "mise", "installs", "bun", "1.4.5", "bin", "bun")
    Bun.spawnSync(["mkdir", "-p", join(fakeBun, "..")])
    Bun.spawnSync(["ln", "-s", process.execPath, fakeBun])
    const p = Bun.spawn(
      [process.execPath, "src/install.ts", "--no-mcp", "--bun", fakeBun, "--claude-settings", settings, "--opencode-plugins", plugins],
      { cwd: ROOT, stdout: "pipe", stderr: "pipe", env: { ...process.env, HARNESS_STATE_DIR: state } },
    )
    const [, stderr, code] = await Promise.all([new Response(p.stdout).text(), new Response(p.stderr).text(), p.exited])
    expect(code, stderr).toBe(0)
    const stable = join(state, "bin", "bun")
    const cmds = harnessCommands(read())
    expect(cmds.length).toBeGreaterThan(0)
    for (const c of cmds) {
      // Decided 2026-11-28: tool.before hooks run through bin/hook (fails closed when bun is missing).
      expect(c.startsWith(`${stable} `) || c.startsWith(`${join(ROOT, "bin", "hook")} `)).toBe(true)
      expect(c).not.toContain("/installs/bun/1.4.5/")
    }
    expect(existsSync(stable)).toBe(true)
    // The OpenCode plugin must not pin the versioned path either.
    const plugin = readdirSync(plugins).map((f) => readFileSync(join(plugins, f), "utf8")).join("\n")
    expect(plugin).not.toContain("/installs/bun/1.4.5/")
  })
})

// Found live 2026-11-27: mcpSteps() only checked that "harness" was registered, so the first apply froze
// OpenCode's MCP server at an old pinned copy (applied/63f09f80…) on the versioned bun path, and every
// later MCP fix (fresh-process apply, integrity) never reached it. A stale registration must be replaced.
describe("MCP registration follows the install", () => {
  test("a stale claude entry is removed and re-added; a stale opencode entry is rewritten in place", async () => {
    const { mcpSteps } = await import("../src/install.ts")
    const oc = join(dir, "opencode.jsonc")
    writeFileSync(
      oc,
      `{\n  // my comment stays\n  "mcp": {\n    "harness": {\n      "type": "local",\n      "command": [\n        "/old/mise/installs/bun/1.4.5/bin/bun",\n        "/old/applied/63f09f80/harness/src/mcp/agent.ts"\n      ]\n    }\n  }\n}\n`,
    )
    const ran: string[] = []
    const fake = (argv: string[]) => {
      ran.push(argv.join(" "))
      if (argv.join(" ") === "claude mcp get harness")
        return { code: 0, out: "harness:\n  Command: /old/mise/installs/bun/1.4.5/bin/bun\n  Args: /old/applied/63f09f80/harness/src/mcp/agent.ts\n" }
      if (argv.join(" ") === "opencode mcp list") return { code: 0, out: "✓ harness       connected\n" }
      return { code: 0, out: "" }
    }
    const opts = {
      dryRun: false, uninstall: false, claudeSettings: settings, opencodePlugins: plugins, opencodeConfig: oc,
      bun: "/state/bin/bun", root: "/state/applied/NEW/harness", mcp: true, mcpProject: null,
    }
    mcpSteps(opts as never, fake)
    expect(ran.some((c) => c.startsWith("claude mcp remove"))).toBe(true)
    expect(ran.some((c) => c.startsWith("claude mcp add-json") && c.includes("/state/applied/NEW/harness/src/mcp/agent.ts") && c.includes("/state/bin/bun"))).toBe(true)
    const text = readFileSync(oc, "utf8")
    expect(text).toContain("// my comment stays")
    expect(text).toContain('"/state/bin/bun"')
    expect(text).toContain('"/state/applied/NEW/harness/src/mcp/agent.ts"')
    expect(text).not.toContain("63f09f80")

    // Current entries are left alone.
    ran.length = 0
    const current = (argv: string[]) => {
      ran.push(argv.join(" "))
      if (argv.join(" ") === "claude mcp get harness")
        return { code: 0, out: "harness:\n  Command: /state/bin/bun\n  Args: /state/applied/NEW/harness/src/mcp/agent.ts\n" }
      return { code: 0, out: "✓ harness       connected\n" }
    }
    const steps = mcpSteps(opts as never, current)
    expect(ran.some((c) => c.startsWith("claude mcp remove") || c.startsWith("claude mcp add"))).toBe(false)
    expect(steps.filter((s) => s.startsWith("no change"))).toHaveLength(2)
  })
})

test("the opencode config decides even when `opencode mcp list` comes back without harness", async () => {
  const { mcpSteps } = await import("../src/install.ts")
  const oc = join(dir, "opencode.jsonc")
  writeFileSync(oc, `{\n  "mcp": {\n    "harness": {\n      "type": "local",\n      "command": ["/old/bun", "/old/agent.ts"]\n    }\n  }\n}\n`)
  const ran: string[] = []
  const fake = (argv: string[]) => {
    ran.push(argv.join(" "))
    return argv[0] === "claude" ? { code: 1, out: "" } : { code: 0, out: "" } // a slow list that lists nothing
  }
  const opts = { dryRun: false, uninstall: false, claudeSettings: settings, opencodePlugins: plugins, opencodeConfig: oc, bun: "/s/bun", root: "/s/h", mcp: true, mcpProject: null }
  mcpSteps(opts as never, fake)
  expect(ran.some((c) => c.startsWith("opencode mcp add"))).toBe(false)
  expect(readFileSync(oc, "utf8")).toContain('"/s/h/src/mcp/agent.ts"')
})

// Fail closed (docs/specs/harness-faults.md): a missing bun made every tool.before guard exit 127, which Claude Code
// reads as non-blocking. Those two entries now run bin/hook; every other hook keeps the stable bun and fails open.
describe("fail-closed hook commands", () => {
  test("only the tool.before entries run through bin/hook", async () => {
    await install()
    const s = read()
    const hook = join(ROOT, "bin/hook")
    const viaHook = harnessCommands(s).filter((c) => c.startsWith(`${hook} `))
    expect(viaHook.sort()).toEqual(
      [
        `${hook} ${join(ROOT, "src/adapters/claude.ts")} tool.before --harness-id=claude-pre-tool`,
        `${hook} ${join(ROOT, "guard-lite.ts")} --harness-id=claude-guard-lite`,
      ].sort(),
    )
    const stable = join(dir, "state", "bin", "bun")
    for (const c of harnessCommands(s).filter((c) => !c.startsWith(`${hook} `))) expect(c.startsWith(`${stable} `)).toBe(true)
  })

  test("the manifest marks exactly those entries as failing closed", () => {
    const closed = MANIFEST.filter((e) => e.tool === "claude" && e.onFailure === "block").map((e) => e.id)
    expect(closed.sort()).toEqual(["claude-guard-lite", "claude-pre-tool"])
  })

  test("a second install over the new format makes no change", async () => {
    await install()
    expect(await install()).toContain("no change")
  })
})
