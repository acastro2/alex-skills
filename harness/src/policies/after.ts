// tool.after: the PR watch hook and the question journal.
import { addWatch } from "../waker/waker.ts"
import { toolKind } from "../turn.ts"
import { allow, q1, toolData, type Env, type Out } from "./util.ts"

const PR_URL = /https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/pull\/(\d+)/

export function afterTool(env: Env): Out {
  const { db, ev } = env
  const base = toolData(ev)
  const kind = toolKind(ev.toolName)

  // gh pr create: watch the new PR so the waker can wake this session.
  if (kind === "shell" && !ev.failed && /\bgh\s+pr\s+create\b/.test(String(ev.input?.command ?? ""))) {
    const m = PR_URL.exec(ev.output ?? "")
    if (m) {
      const target = `${m[1]}#${m[2]}`
      addWatch(db, { session: ev.session, kind: "pr", target })
      base.watch = target
    }
  }

  // A question tool call that got its answer.
  if (kind === "question") {
    const last = q1<{ event: string }>(
      db,
      "select event from journal where session_id = ? and event in ('question.asked', 'question.answered') order by seq desc limit 1",
      ev.session,
    )
    if (last?.event === "question.asked") return allow({ event: "question.answered", data: base })
    return allow({ data: base })
  }

  return allow({ data: base })
}
