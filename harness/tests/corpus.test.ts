import { expect, test } from "bun:test"
import { readFileSync } from "node:fs"
import { join } from "node:path"
import { ClaudeParser, parseOpenCodePart, type OpenCodePartRow } from "../src/eval/corpus.ts"

const fx = (f: string) => readFileSync(join(import.meta.dir, "fixtures", "replay", f), "utf8")
const SINCE = Date.parse("2026-11-01T00:00:00Z")

test("claude parser pairs tool_use with its tool_result, in one transcript", () => {
  const p = new ClaudeParser(SINCE)
  for (const l of fx("claude.jsonl").split("\n")) p.feed(l)
  const calls = p.finish()
  const by = Object.fromEntries(calls.map((c) => [c.tool, c]))

  expect(by.Bash).toMatchObject({
    source: "claude",
    session: "s-claude-1",
    cwd: "/work/repo",
    time: Date.parse("2026-11-20T10:00:01.000Z"),
    input: { command: "git status", description: "status" },
    hadResult: true,
    resultError: false,
    resultHead: "On branch main\nnothing to commit",
  })
  // is_error and block-array content
  expect(by.Read).toMatchObject({ hadResult: true, resultError: true, resultHead: "File does not exist." })
  // no result yet: kept, hadResult false
  expect(by["mcp__atlassian__getJiraIssue"]).toMatchObject({ hadResult: false, resultError: false })
})

test("claude parser drops calls older than the window and survives junk lines", () => {
  const p = new ClaudeParser(SINCE)
  for (const l of fx("claude.jsonl").split("\n")) p.feed(l)
  expect(p.finish().map((c) => c.tool).sort()).toEqual(["Bash", "Read", "mcp__atlassian__getJiraIssue"])
})

test("claude parser keeps the raw input (replay needs it) and scrubs only the result head", () => {
  const p = new ClaudeParser(SINCE)
  p.feed(
    JSON.stringify({ type: "assistant", sessionId: "s", cwd: "/", timestamp: "2026-11-20T10:00:00Z", message: { content: [{ type: "tool_use", id: "t", name: "Bash", input: { command: "echo hi" } }] } }),
  )
  p.feed(
    JSON.stringify({ type: "user", sessionId: "s", timestamp: "2026-11-20T10:00:01Z", message: { content: [{ type: "tool_result", tool_use_id: "t", content: "token=hunter2hunter2" }] } }),
  )
  const [c] = p.finish()
  expect(c!.input).toEqual({ command: "echo hi" })
  expect(c!.resultHead).toBe("token=[redacted]")
})

const rows = JSON.parse(fx("opencode-parts.json")) as OpenCodePartRow[]

test("opencode part: completed shell call keeps host tool name, input and the session directory", () => {
  expect(parseOpenCodePart(rows[0]!)).toMatchObject({
    source: "opencode",
    session: "ses_1",
    cwd: "/work/repo",
    time: 1795700000000,
    tool: "shell",
    input: { command: "ls", workdir: "/work/repo/sub" },
    hadResult: true,
    resultError: false,
    resultHead: "a b",
  })
})

test("opencode part: a non-zero exit is an error result", () => {
  expect(parseOpenCodePart(rows[1]!)).toMatchObject({ hadResult: true, resultError: true })
})

test("opencode part: a host or hook rejection is an error result with its type", () => {
  expect(parseOpenCodePart(rows[2]!)).toMatchObject({ hadResult: true, resultError: true, errorType: "permission.rejected", resultHead: "Recursive delete outside the allowlist." })
})

test("opencode part: a running call has no result; non-tool parts are skipped", () => {
  expect(parseOpenCodePart(rows[3]!)).toMatchObject({ tool: "browse_eval", hadResult: false, resultError: false })
  expect(parseOpenCodePart(rows[4]!)).toBeNull()
})
