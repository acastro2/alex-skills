// Regression guards for pr-body same-line heredoc body-files and guard-lite background pass-through.
import { afterEach, beforeEach, describe, expect, test } from "bun:test"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { claudeCall, liteCheck, unavailableCheck } from "../guard-lite.ts"
import { writesPrBody } from "../src/policies/prbody.ts"

const STRUCTURED = "## Why\nFixes false deny.\n\n## What\nChecks the heredoc body.\n"
const UNSTRUCTURED = "Quick tweak with no sections.\n"

let dir: string
let prevStateDir: string | undefined

beforeEach(() => {
  prevStateDir = process.env.HARNESS_STATE_DIR
  mkdirSync("/tmp/opencode", { recursive: true })
  dir = mkdtempSync(join("/tmp/opencode", "harness-false-denies-"))
  process.env.HARNESS_STATE_DIR = dir
})

afterEach(() => {
  if (prevStateDir === undefined) delete process.env.HARNESS_STATE_DIR
  else process.env.HARNESS_STATE_DIR = prevStateDir
  rmSync(dir, { recursive: true, force: true })
})

describe("pr-body same-line heredoc --body-file", () => {
  test("allows structured heredoc written to the same --body-file path via cat or tee", () => {
    const cases = [
      `cat > $S/pr.md <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file $S/pr.md`,
      `S=${dir}; cat >| "$S/pr.md" <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file "$S/pr.md"`,
      `cat <<'EOF' > $S/pr.md\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file=$S/pr.md`,
      `tee $S/pr.md <<'EOF'\n${STRUCTURED}EOF\ngh pr edit 42 --body-file $S/pr.md`,
      `cat <<'EOF' | tee $S/pr.md\n${STRUCTURED}EOF\ngh pr create --title "t" -F $S/pr.md`,
      `cat > $S/pr.md <<'EOF'\n${STRUCTURED}EOF\npython3 ~/.agents/skills/alex-voice/scripts/voice_check.py $S/pr.md --register docs\ngh pr create --title "t" --body-file $S/pr.md`,
      `gh pr create --title "t" --body-file - <<'EOF'\n${STRUCTURED}EOF`,
    ]
    for (const cmd of cases) {
      expect(writesPrBody(cmd, dir)).toBe(false)
    }
  })

  test("checks the heredoc body instead of disk, and rejects mismatched targets", () => {
    const bodyPath = join(dir, "pr.md")
    writeFileSync(bodyPath, STRUCTURED)

    // Existing structured file on disk (not written in same command) stays allowed.
    expect(writesPrBody(`gh pr create --title "t" --body-file ${bodyPath}`, dir)).toBe(false)

    // Overwriting it with an unstructured heredoc in the same command must deny (must not read disk).
    expect(writesPrBody(`cat > ${bodyPath} <<'EOF'\n${UNSTRUCTURED}EOF\ngh pr create --title "t" --body-file ${bodyPath}`, dir)).toBe(true)

    // Writing a structured heredoc to a different path must not satisfy --body-file.
    expect(writesPrBody(`cat > $S/other.md <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file $S/pr.md`, dir)).toBe(true)
  })

  test("fails closed when the --body-file path is written by echo, printf, cp or python", () => {
    const bodyPath = join(dir, "pr.md")
    const srcPath = join(dir, "src.md")
    writeFileSync(bodyPath, STRUCTURED)
    writeFileSync(srcPath, STRUCTURED)

    const cases = [
      `echo "${STRUCTURED}" > ${bodyPath}; gh pr create --title "t" --body-file ${bodyPath}`,
      `printf "%s" "${STRUCTURED}" > ${bodyPath}; gh pr create --title "t" --body-file ${bodyPath}`,
      `cp ${srcPath} ${bodyPath}; gh pr create --title "t" --body-file ${bodyPath}`,
      `python3 -c 'open("${bodyPath}", "w").write("""${STRUCTURED}""")'; gh pr create --title "t" --body-file ${bodyPath}`,
      `cat >> ${bodyPath} <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file ${bodyPath}`,
      `tee -a ${bodyPath} <<'EOF'\n${STRUCTURED}EOF\ngh pr create --title "t" --body-file ${bodyPath}`,
    ]
    for (const cmd of cases) {
      expect(writesPrBody(cmd, dir)).toBe(true)
    }
  })
})

describe("guard-lite background flag", () => {
  test("claudeCall passes background and run_in_background flags through", () => {
    expect(claudeCall({ tool_name: "Bash", tool_input: { command: "sleep 120", background: true }, cwd: dir })).toEqual({
      tool: "shell",
      command: "sleep 120",
      cwd: dir,
      background: true,
      run_in_background: true,
    })
    expect(claudeCall({ tool_name: "Bash", tool_input: { command: "sleep 120", run_in_background: true }, cwd: dir })).toEqual({
      tool: "shell",
      command: "sleep 120",
      cwd: dir,
      run_in_background: true,
    })
    expect(claudeCall({ tool_name: "Bash", tool_input: { command: "sleep 120", background: "true" }, cwd: dir })).toEqual({
      tool: "shell",
      command: "sleep 120",
      cwd: dir,
    })
  })

  test("liteCheck and unavailableCheck skip long-wait on background calls but keep safety denies", async () => {
    expect(await liteCheck({ tool: "shell", command: "sleep 120", cwd: dir, background: true })).toBeNull()
    expect(await liteCheck({ tool: "shell", command: "sleep 120", cwd: dir, run_in_background: true })).toBeNull()
    expect(await unavailableCheck({ tool: "shell", command: "sleep 120", cwd: dir, background: true })).toBeNull()

    // Foreground sleep 120 stays denied.
    expect(await liteCheck({ tool: "shell", command: "sleep 120", cwd: dir })).toContain("Drive, don't wait")

    // Destructive and ledger-write rules still deny even when background: true.
    expect(await liteCheck({ tool: "shell", command: "git reset --hard", cwd: dir, background: true })).not.toBeNull()
    expect(
      await liteCheck({
        tool: "shell",
        command: "sqlite3 ~/.local/state/harness/ledger.db 'delete from journal'",
        cwd: dir,
        background: true,
      }),
    ).not.toBeNull()
  })
})
