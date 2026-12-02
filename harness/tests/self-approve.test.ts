import { describe, expect, test } from "bun:test"
import { checkShell, type ShellCtx } from "../src/shell/rules"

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

describe("self-approve guard", () => {
  test("denies inline bun -e import of cli.ts calling approve", () => {
    const cmd = `bun -e "import { main } from '/home/u/.agents/skills/harness/src/cli.ts'; main(['approve','deadbeef'])"`
    expect(checkShell(cmd, ctx)?.ruleId).toBe("harness-self")
  })

  test("allows benign bun -e inline code", () => {
    expect(checkShell('bun -e "console.log(1)"', ctx)).toBeNull()
  })
})
