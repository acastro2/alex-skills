// D49: the one list of harness hook entries. install.ts writes both tools' config from it.
// Command placeholders: {bun} = the bun binary, {hook} = {root}/bin/hook (the fail-closed wrapper), {root} = the harness directory.

export interface ManifestEntry {
  id: string
  tool: "claude" | "opencode"
  event: string // Claude hook event name, or "*" for the OpenCode plugin
  transport: "command" | "plugin"
  matcher?: string
  onFailure?: "block" | "continue"
  command?: string[]
}

export const HARNESS_ID_FLAG = "--harness-id="

// onFailure "block": the command runs through {hook} (bin/hook), which denies when bun or the script cannot run.
// "continue": it runs the stable bun directly, so a broken harness never traps a session (stop, prompt, session hooks).
function claude(id: string, event: string, arg: string, matcher?: string, onFailure: "block" | "continue" = "continue"): ManifestEntry {
  return {
    id,
    tool: "claude",
    event,
    transport: "command",
    ...(matcher ? { matcher } : {}),
    onFailure,
    command: [onFailure === "block" ? "{hook}" : "{bun}", "{root}/src/adapters/claude.ts", arg],
  }
}

export const MANIFEST: ManifestEntry[] = [
  claude("claude-session-start", "SessionStart", "session.start"),
  claude("claude-prompt", "UserPromptSubmit", "prompt"),
  claude("claude-pre-tool", "PreToolUse", "tool.before", "*", "block"),
  claude("claude-post-tool", "PostToolUse", "tool.after", "*"),
  claude("claude-stop", "Stop", "stop"),
  claude("claude-subagent-stop", "SubagentStop", "stop"),
  claude("claude-session-end", "SessionEnd", "session.end"),
  {
    id: "claude-guard-lite",
    tool: "claude",
    event: "PreToolUse",
    transport: "command",
    matcher: "Bash|Edit|Write|MultiEdit",
    onFailure: "block",
    command: ["{hook}", "{root}/guard-lite.ts"],
  },
  { id: "opencode-plugin", tool: "opencode", event: "*", transport: "plugin", onFailure: "continue" },
]
