// Server-side join of approval-related journal events for GET /api/approvals.
// Read-only: never writes to the ledger. Queries are bounded by time and indexed by (event, time).
import type { Database } from "bun:sqlite";
import { sessionSlug } from "./snapshot.ts";

export type ApprovalOutcome = "approved" | "declined" | "auto" | "failed";
export type ApprovalKind = "merge" | "deploy" | "cleanup" | "review" | "harness" | "other";

export interface ApprovalLink {
  label: string;
  url: string;
}

export interface ApprovalRow {
  id: string;
  seq: number;
  time: number;
  outcome: ApprovalOutcome;
  kind: ApprovalKind;
  summary: string;
  command: string | null;
  why: string | null;
  auto_reason: string | null;
  auto_code: string | null;
  asked_after_skip: boolean;
  jev_p: number | null;
  jev_complete: number | null;
  jev_factors: Record<string, number> | null;
  channel: string | null;
  grant_seq: number | null;
  token_id: string | null;
  offer_id: string | null;
  request_id: string | null;
  session_id: string | null;
  session_slug: string | null;
  repo: string | null;
  pr: number | null;
  run_id: number | null;
  branch: string | null;
  links: ApprovalLink[];
  error: string | null;
}

export interface ApprovalDayBucket {
  day: string;
  approved: number;
  auto: number;
  declined: number;
  failed: number;
  asked_after_skip: number;
}

export interface ApprovalsCounts {
  approved: number;
  declined: number;
  auto: number;
  failed: number;
  asked_after_skip: number;
  taps_saved: number;
}

export interface ApprovalsPage {
  since: number;
  until: number;
  counts: ApprovalsCounts;
  days: ApprovalDayBucket[];
  rows: ApprovalRow[];
  total: number;
  truncated: boolean;
}

export interface ApprovalsQuery {
  since?: number;
  limit?: number;
  now?: number;
}

const DEFAULT_WINDOW_MS = 7 * 24 * 60 * 60 * 1000;
const MAX_LIMIT = 2000;
const DEFAULT_LIMIT = 500;

const EVENTS = [
  "grant",
  "grant.offer",
  "command.approved",
  "command.done",
  "command.failed",
  "command.declined",
  "elicit.declined",
  "merge.auto",
  "merge.auto_skipped",
  "deploy.auto",
  "deploy.auto_skipped",
  "cleanup.auto",
  "cleanup.auto_skipped",
  "question.answered",
  "harness.apply",
  "config.apply",
] as const;

const REASON_MAP: Record<string, string> = {
  // Auto-cleanup proofs
  merged_pr: "branch head is a merged PR",
  merged_in_default: "branch is already merged into default",
  in_default: "commits are already in default branch",
  dangling_symlink_under_home: "dangling symlink under $HOME",
  // Auto-skip reasons
  sensitive_path: "touches a sensitive path (CI, auth, infra, or harness)",
  too_many_files: "changes more files than the auto-merge limit",
  diff_too_large: "diff exceeds the auto-merge line limit",
  jev_incomplete: "Jev marked the diff context incomplete",
  jev_unsure: "Jev confidence was in the unsure band (0.20–0.80)",
  jev_risk: "Jev risk score exceeded the auto-approve threshold",
  author_not_allowed: "PR author is not on the auto-merge allowlist",
  admin_not_allowed: "admin-bypass merge is not allowed for auto-merge",
  draft: "PR is still a draft",
  not_mergeable: "PR is not cleanly mergeable",
  not_open: "PR is not open",
  pr_meta_unavailable: "could not load PR metadata from GitHub",
  hourly_cap: "hourly cap of 30 reached",
  head_unpushed: "worktree has commits not on origin",
  dev_apply_missing: "no matching dev apply found before prod",
  ignored_dir_not_build_output: "worktree has ignored files outside build output",
  branch_unmerged_unpushed: "branch has unmerged, unpushed commits",
  // Auto-approve rationales
  merge_auto: "low-risk PR passed Jev risk check and allowlist",
  deploy_auto: "prod plan matched dev apply with low Jev risk",
};

export function explainReason(code: string | null | undefined): string | null {
  if (!code) return null;
  if (REASON_MAP[code]) return REASON_MAP[code];
  return code.replace(/[_-]+/g, " ");
}

interface RawRow {
  seq: number;
  session_id: string | null;
  time: number;
  event: string;
  outcome: string | null;
  reason: string | null;
  prompt_text: string | null;
  data_json: string | null;
}

type JsonObj = Record<string, unknown>;

function parseJson(raw: string | null): JsonObj {
  if (!raw) return {};
  try {
    const v = JSON.parse(raw);
    return v && typeof v === "object" && !Array.isArray(v) ? (v as JsonObj) : {};
  } catch {
    return {};
  }
}

const str = (v: unknown): string | null => (typeof v === "string" && v.trim() ? v.trim() : null);
const num = (v: unknown): number | null => (typeof v === "number" && Number.isFinite(v) ? v : null);

function parseFactors(v: unknown): Record<string, number> | null {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out: Record<string, number> = {};
  for (const [k, val] of Object.entries(v as JsonObj)) {
    if (typeof val === "number" && Number.isFinite(val)) out[k] = val;
  }
  return Object.keys(out).length ? out : null;
}

function stripCmdTarget(target: string | null): string | null {
  if (!target) return null;
  let s = target.trim();
  if (s.startsWith("cmd ")) s = s.slice(4).trim();
  s = s.replace(/\s*\[sha:[^\]]+\]\s*$/i, "").trim();
  return s || null;
}

function extractWhyFromText(text: string | null): string | null {
  if (!text) return null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(?:[^\w\n]{0,4}\s*)?WHY:\s*(.+)$/i);
    if (m && m[1].trim()) return m[1].trim();
  }
  return null;
}

function extractWhatFromText(text: string | null): string | null {
  if (!text) return null;
  for (const line of text.split(/\r?\n/)) {
    const m = line.match(/^(?:[^\w\n]{0,4}\s*)?WHAT:\s*(.+)$/i);
    if (m && m[1].trim()) return m[1].trim();
  }
  return null;
}

function parseRepoPrRun(command: string | null, message: string | null, data: JsonObj): {
  repo: string | null;
  pr: number | null;
  run_id: number | null;
  branch: string | null;
  env: string | null;
} {
  let repo = str(data.repo);
  let pr = num(data.pr);
  let run_id = num(data.run_id);
  let branch: string | null = null;
  const env = str(data.env);

  const src = `${command ?? ""}\n${message ?? ""}`;

  if (!repo) {
    const rFlag = src.match(/(?:-R|--repo)\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)/);
    if (rFlag) repo = rFlag[1];
  }
  if (!repo) {
    const apiRepo = src.match(/repos\/([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\//);
    if (apiRepo && !apiRepo[1].includes("[redacted]")) repo = apiRepo[1];
  }
  if (!repo) {
    const hashRef = src.match(/\b([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#(\d+)\b/);
    if (hashRef) {
      repo = hashRef[1];
      if (pr === null) pr = Number(hashRef[2]);
    }
  }
  if (!repo) {
    const onRun = src.match(/\bon\s+([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)\s+run\s+(\d+)/i);
    if (onRun) {
      repo = onRun[1];
      if (run_id === null) run_id = Number(onRun[2]);
    }
  }

  if (pr === null && command) {
    const m = command.match(/\bgh\s+pr\s+(?:merge|review|close|reopen|edit|comment)\s+(\d+)\b/);
    if (m) pr = Number(m[1]);
  }
  if (run_id === null) {
    const m = src.match(/(?:actions\/runs\/|\brun\s+(?:rerun\s+)?)(\d{6,})\b/i);
    if (m) run_id = Number(m[1]);
  }

  if (command) {
    const refDel = command.match(/git\/refs\/heads\/([^\s'"]+)/);
    if (refDel) branch = refDel[1];
    const brDel = command.match(/\bgit\b.*\bbranch\s+-[dD]\s+([^\s'"]+)/);
    if (!branch && brDel) branch = brDel[1];
  }
  if (!branch && str(data.cleanup_kind)?.includes("branch")) {
    branch = str(data.target);
  }

  return { repo, pr, run_id, branch, env };
}

function classifyKind(
  command: string | null,
  grantKind: string | null,
  cleanupKind: string | null,
  target: string | null,
  message: string | null,
): ApprovalKind {
  if (grantKind === "harness" || target?.startsWith("harness-apply") || target?.startsWith("config-apply")) return "harness";
  if (cleanupKind) return "cleanup";
  const c = (command ?? "").trim();
  if (/^gh\s+pr\s+merge\b/.test(c) || /\/merges\b/.test(c) || (grantKind === "merge" && !c)) return "merge";
  if (grantKind === "deploy" || /pending_deployments|_deployments\b|\/deployments\b/.test(c) || (message && /Approve\s+\S+\s+on\s+.*\brun\s+\d+/i.test(message))) return "deploy";
  if (/^gh\s+pr\s+review\b/.test(c)) return "review";
  if (
    /^rm\s+/.test(c) ||
    /\/git\/refs\/heads\//.test(c) ||
    /\bgit\b.*\b(?:branch\s+-[dD]|worktree\s+remove)\b/.test(c) ||
    /\bpush\s+\S+\s+--delete\b/.test(c)
  ) {
    return "cleanup";
  }
  return "other";
}

function shortRepo(repo: string | null): string | null {
  if (!repo) return null;
  // Keep owner/repo when short, otherwise strip very long org prefix for readability in summaries.
  return repo.startsWith("ChamberlainGroup-myQ-Shared/")
    ? repo.slice("ChamberlainGroup-myQ-Shared/".length)
    : repo.startsWith("ChamberlainGroup-myQ-Middleware/")
      ? repo.slice("ChamberlainGroup-myQ-Middleware/".length)
      : repo;
}

function buildSummary(
  kind: ApprovalKind,
  command: string | null,
  target: string | null,
  whatText: string | null,
  meta: { repo: string | null; pr: number | null; run_id: number | null; branch: string | null; env: string | null; cleanup_kind: string | null; cleanup_target: string | null; request_id: string | null; sha: string | null },
): string {
  const sr = shortRepo(meta.repo);
  if (kind === "merge" && meta.pr !== null) {
    return sr ? `Merge ${sr}#${meta.pr}` : `Merge PR #${meta.pr}`;
  }
  if (kind === "deploy" && meta.run_id !== null) {
    const env = meta.env ?? (whatText?.match(/Approve\s+([^\s]+)\s+on/i)?.[1] ?? "production");
    return sr ? `Approve ${env} on ${sr} run ${meta.run_id}` : `Approve ${env} on run ${meta.run_id}`;
  }
  if (kind === "review" && meta.pr !== null) {
    const verb = command?.includes("--approve") ? "Approve review on" : "Review";
    return sr ? `${verb} ${sr}#${meta.pr}` : `${verb} PR #${meta.pr}`;
  }
  if (kind === "cleanup") {
    if (meta.cleanup_kind === "dangling_link" || command?.startsWith("rm ")) {
      const p = meta.cleanup_target ?? command?.replace(/^rm\s+/, "") ?? "symlink";
      const base = p.split("/").pop() || p;
      return `Remove dangling link ${base}`;
    }
    if (meta.branch) {
      return sr ? `Delete branch ${meta.branch} in ${sr}` : `Delete branch ${meta.branch}`;
    }
    if (command?.includes("worktree remove")) {
      const wt = command.split(/\s+/).pop() ?? "";
      return `Remove worktree ${wt.split("/").pop() || wt}`;
    }
  }
  if (kind === "harness") {
    if (target?.startsWith("config-apply")) return "Apply live config patch";
    const sha8 = meta.sha?.slice(0, 8) ?? whatText?.match(/Apply harness change ([0-9a-f]{7,8})/i)?.[1];
    return sha8 ? `Apply harness change ${sha8}` : "Apply harness change";
  }
  if (whatText) {
    const cut = whatText.split(" — ")[0].trim();
    return cut.length > 96 ? `${cut.slice(0, 95)}…` : cut;
  }
  const fallback = command ?? target ?? "Approval";
  return fallback.length > 96 ? `${fallback.slice(0, 95)}…` : fallback;
}

function buildLinks(repo: string | null, pr: number | null, run_id: number | null): ApprovalLink[] {
  const links: ApprovalLink[] = [];
  if (repo && repo.includes("/") && !repo.includes("[redacted]")) {
    if (pr !== null) links.push({ label: `${shortRepo(repo)}#${pr}`, url: `https://github.com/${repo}/pull/${pr}` });
    if (run_id !== null) links.push({ label: `Run ${run_id}`, url: `https://github.com/${repo}/actions/runs/${run_id}` });
  }
  return links;
}

function localDayKey(ms: number): string {
  const d = new Date(ms);
  const y = d.getFullYear();
  const m = String(d.getMonth() + 1).padStart(2, "0");
  const day = String(d.getDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

function buildDayBuckets(since: number, until: number, rows: ApprovalRow[]): ApprovalDayBucket[] {
  const map = new Map<string, ApprovalDayBucket>();
  // Pre-seed every day in the window so the chart axis has honest zero-height days.
  const start = new Date(since);
  start.setHours(0, 0, 0, 0);
  const end = new Date(until);
  end.setHours(0, 0, 0, 0);
  const cursor = new Date(start.getTime());
  let guard = 0;
  while (cursor.getTime() <= end.getTime() && guard < 95) {
    const key = localDayKey(cursor.getTime());
    map.set(key, { day: key, approved: 0, auto: 0, declined: 0, failed: 0, asked_after_skip: 0 });
    cursor.setDate(cursor.getDate() + 1);
    guard += 1;
  }
  for (const r of rows) {
    const key = localDayKey(r.time);
    let b = map.get(key);
    if (!b) {
      b = { day: key, approved: 0, auto: 0, declined: 0, failed: 0, asked_after_skip: 0 };
      map.set(key, b);
    }
    b[r.outcome] += 1;
    if (r.asked_after_skip) b.asked_after_skip += 1;
  }
  return [...map.values()].sort((a, b) => a.day.localeCompare(b.day));
}

function isDeclineAnswer(row: RawRow, data: JsonObj): boolean {
  if (typeof row.prompt_text === "string" && /^no\b/i.test(row.prompt_text.trim())) {
    // Only count question-tool answers, not free-form user prompts starting with "no".
    if (data.via === "prompt") return false;
    return true;
  }
  const ans = data.answers ?? data.answer;
  if (typeof ans === "string") return ans.trim().toLowerCase() === "no";
  if (Array.isArray(ans)) {
    const flat = ans.flat(2).map((x) => String(x).trim().toLowerCase());
    return flat.includes("no");
  }
  return false;
}

export function approvalsPage(db: Database, q: ApprovalsQuery = {}): ApprovalsPage {
  const now = q.now ?? Date.now();
  const since = q.since !== undefined && Number.isFinite(q.since) ? q.since : now - DEFAULT_WINDOW_MS;
  const limit = Math.max(1, Math.min(MAX_LIMIT, Math.floor(q.limit ?? DEFAULT_LIMIT)));

  // Look back 2 minutes before `since` for preceding offers/skips that belong to a grant inside the window.
  const lookback = since - 120_000;
  const placeholders = EVENTS.map(() => "?").join(",");
  const raw = db
    .query(
      `SELECT seq, session_id, time, event, outcome, reason, prompt_text, data_json
       FROM journal
       WHERE event IN (${placeholders}) AND time >= ?
       ORDER BY seq ASC`,
    )
    .all(...EVENTS, lookback) as RawRow[];

  const repos = new Map<string, string | null>();
  for (const s of db.query("SELECT id, repo FROM sessions").all() as { id: string; repo: string | null }[]) {
    repos.set(s.id, s.repo);
  }
  const slugOf = (sid: string | null) => (sid ? sessionSlug(sid, repos.get(sid) ?? null) : null);

  interface Parsed {
    row: RawRow;
    data: JsonObj;
  }
  const parsed: Parsed[] = raw.map((row) => ({ row, data: parseJson(row.data_json) }));

  // Index helper lookups.
  const offersById = new Map<string, Parsed>();
  const offersBySession = new Map<string, Parsed[]>();
  const approvedByToken = new Map<string, Parsed>();
  const approvedAuto: Parsed[] = [];
  const autoEvents: Parsed[] = [];
  const skipEventsBySession = new Map<string, Parsed[]>();
  const doneOrFailBySession = new Map<string, Parsed[]>();
  const applyByRequest = new Map<string, Parsed>();
  const grants: Parsed[] = [];
  const explicitDeclines: Parsed[] = [];
  const questionNoBySession = new Map<string, Parsed[]>();

  for (const p of parsed) {
    const ev = p.row.event;
    const sid = p.row.session_id ?? "";
    if (ev === "grant.offer") {
      const oid = str(p.data.offer_id);
      if (oid) offersById.set(oid, p);
      if (sid) {
        const list = offersBySession.get(sid) ?? [];
        list.push(p);
        offersBySession.set(sid, list);
      }
    } else if (ev === "grant") {
      grants.push(p);
    } else if (ev === "command.approved") {
      const tid = str(p.data.token_id);
      if (tid) approvedByToken.set(tid, p);
      if (p.data.auto === true) approvedAuto.push(p);
    } else if (ev === "merge.auto" || ev === "deploy.auto" || ev === "cleanup.auto") {
      autoEvents.push(p);
    } else if (ev === "merge.auto_skipped" || ev === "deploy.auto_skipped" || ev === "cleanup.auto_skipped") {
      if (sid) {
        const list = skipEventsBySession.get(sid) ?? [];
        list.push(p);
        skipEventsBySession.set(sid, list);
      }
    } else if (ev === "command.done" || ev === "command.failed") {
      if (sid) {
        const list = doneOrFailBySession.get(sid) ?? [];
        list.push(p);
        doneOrFailBySession.set(sid, list);
      }
    } else if (ev === "command.declined" || ev === "elicit.declined") {
      explicitDeclines.push(p);
    } else if (ev === "harness.apply" || ev === "config.apply") {
      const rid = str(p.data.request_id);
      if (rid) applyByRequest.set(rid, p);
    } else if (ev === "question.answered" && isDeclineAnswer(p.row, p.data)) {
      if (sid) {
        const list = questionNoBySession.get(sid) ?? [];
        list.push(p);
        questionNoBySession.set(sid, list);
      }
    }
  }

  const usedSkipSeqs = new Set<number>();
  const usedAutoEventSeqs = new Set<number>();
  const usedDoneSeqs = new Set<number>();
  const grantedOfferIds = new Set<string>();

  function findSkip(sid: string | null, beforeTime: number, meta: { repo: string | null; pr: number | null; run_id: number | null }): Parsed | null {
    if (!sid) return null;
    const list = skipEventsBySession.get(sid);
    if (!list) return null;
    let best: Parsed | null = null;
    for (let i = list.length - 1; i >= 0; i--) {
      const s = list[i];
      if (usedSkipSeqs.has(s.row.seq)) continue;
      const dt = beforeTime - s.row.time;
      if (dt < -2000 || dt > 120_000) continue;
      const sPr = num(s.data.pr);
      const sRun = num(s.data.run_id);
      const sRepo = str(s.data.repo);
      if (meta.pr !== null && sPr !== null && meta.pr !== sPr) continue;
      if (meta.run_id !== null && sRun !== null && meta.run_id !== sRun) continue;
      if (meta.repo && sRepo && meta.repo !== sRepo && !sRepo.endsWith(`/${shortRepo(meta.repo)}`)) continue;
      best = s;
      break;
    }
    if (best) usedSkipSeqs.add(best.row.seq);
    return best;
  }

  function findDoneOrFail(sid: string | null, afterSeq: number, afterTime: number, command: string | null): Parsed | null {
    if (!sid) return null;
    const list = doneOrFailBySession.get(sid);
    if (!list) return null;
    for (const d of list) {
      if (usedDoneSeqs.has(d.row.seq)) continue;
      if (d.row.seq <= afterSeq) continue;
      if (d.row.time - afterTime > 120_000) break;
      const dCmd = str(d.data.command);
      if (command && dCmd && dCmd !== command && !dCmd.startsWith(command.slice(0, 32)) && !command.startsWith(dCmd.slice(0, 32))) continue;
      usedDoneSeqs.add(d.row.seq);
      return d;
    }
    return null;
  }

  function findMatchingAutoEvent(sid: string | null, nearTime: number, command: string | null, data: JsonObj): Parsed | null {
    const cRepo = str(data.repo);
    const cKind = str(data.cleanup_kind);
    let best: Parsed | null = null;
    for (const a of autoEvents) {
      if (usedAutoEventSeqs.has(a.row.seq)) continue;
      if (sid && a.row.session_id && a.row.session_id !== sid) continue;
      if (Math.abs(a.row.time - nearTime) > 15_000) continue;
      if (cKind && str(a.data.kind) && str(a.data.kind) !== cKind) continue;
      if (cRepo && str(a.data.repo) && str(a.data.repo) !== cRepo) continue;
      if (a.row.event === "merge.auto" && command && !command.includes("merge")) continue;
      if (a.row.event === "deploy.auto" && command && !command.includes("deployment")) continue;
      best = a;
      break;
    }
    if (best) usedAutoEventSeqs.add(best.row.seq);
    return best;
  }

  const allRows: ApprovalRow[] = [];

  // 1. Grants (Alex approved via question, elicitation, prompt, or passkey).
  for (const g of grants) {
    if (g.row.time < since) continue;
    const offerId = str(g.data.offer_id);
    if (offerId) grantedOfferIds.add(offerId);
    const offer = offerId ? offersById.get(offerId) ?? null : null;
    const tokenId = str(g.data.token_id);
    const approved = tokenId ? approvedByToken.get(tokenId) ?? null : null;
    const requestId = str(g.data.request_id) ?? str(offer?.data.request_id);
    const applied = requestId ? applyByRequest.get(requestId) ?? null : null;

    const target = str(g.data.target) ?? str(offer?.data.target);
    const command = str(approved?.data.command) ?? stripCmdTarget(target);
    const offerQuestion = str(offer?.data.question);
    const approvedMsg = str(approved?.data.message);
    const message = offerQuestion ?? approvedMsg;

    const meta = parseRepoPrRun(command, message, { ...g.data, ...offer?.data, ...approved?.data });
    const kind = classifyKind(command, str(g.data.kind), null, target, message);
    const whatText = extractWhatFromText(message);
    const why = str(approved?.data.reason) ?? extractWhyFromText(offerQuestion) ?? extractWhyFromText(approvedMsg) ?? str(g.row.reason);

    const anchorTime = offer?.row.time ?? g.row.time;
    const skip = findSkip(g.row.session_id, anchorTime, meta);
    const skipCode = str(skip?.data.reason) ?? offerQuestion?.match(/AUTO:\s*skipped\s*[—-]\s*([a-z0-9_]+)/i)?.[1] ?? null;

    const done = approved
      ? findDoneOrFail(g.row.session_id, approved.row.seq, approved.row.time, command)
      : findDoneOrFail(g.row.session_id, g.row.seq, g.row.time, command);
    const failed = done?.row.event === "command.failed";
    const error = failed ? str(done.row.reason) ?? str(done.data.output) ?? "Command failed" : null;

    const summary = buildSummary(kind, command, target, whatText, {
      ...meta,
      cleanup_kind: null,
      cleanup_target: null,
      request_id: requestId,
      sha: str(applied?.data.sha),
    });

    allRows.push({
      id: `g:${g.row.seq}`,
      seq: g.row.seq,
      time: g.row.time,
      outcome: failed ? "failed" : "approved",
      kind,
      summary,
      command,
      why,
      auto_reason: explainReason(skipCode),
      auto_code: skipCode,
      asked_after_skip: Boolean(skip || skipCode),
      jev_p: num(skip?.data.p),
      jev_complete: num(skip?.data.complete),
      jev_factors: parseFactors(skip?.data.factors),
      channel: str(g.data.channel) ?? "question",
      grant_seq: g.row.seq,
      token_id: tokenId,
      offer_id: offerId,
      request_id: requestId,
      session_id: g.row.session_id,
      session_slug: slugOf(g.row.session_id),
      repo: meta.repo,
      pr: meta.pr,
      run_id: meta.run_id,
      branch: meta.branch,
      links: buildLinks(meta.repo, meta.pr, meta.run_id),
      error,
    });
  }

  // 2. Auto-approved commands (ran with no tap).
  for (const a of approvedAuto) {
    if (a.row.time < since) continue;
    const command = str(a.data.command);
    const matched = findMatchingAutoEvent(a.row.session_id, a.row.time, command, a.data);
    const message = str(a.data.message);
    const combined: JsonObj = { ...(matched?.data ?? {}), ...a.data };
    const meta = parseRepoPrRun(command, message, combined);
    const cleanupKind = str(a.data.cleanup_kind) ?? (matched?.row.event === "cleanup.auto" ? str(matched.data.kind) : null);
    const kind = classifyKind(command, matched?.row.event === "merge.auto" ? "merge" : matched?.row.event === "deploy.auto" ? "deploy" : null, cleanupKind, null, message);

    const proofCode =
      str(a.data.cleanup_proof) ??
      str(matched?.data.proof) ??
      (matched?.row.event === "merge.auto" ? "merge_auto" : matched?.row.event === "deploy.auto" ? "deploy_auto" : "auto");

    const done = findDoneOrFail(a.row.session_id, a.row.seq, a.row.time, command);
    const failed = done?.row.event === "command.failed";
    const error = failed ? str(done.row.reason) ?? str(done.data.output) ?? "Command failed" : null;

    const jevP = num(a.data.auto_p) ?? num(matched?.data.p);
    const jevFactors = parseFactors(a.data.auto_factors) ?? parseFactors(matched?.data.factors);
    const jevComplete = num(matched?.data.complete) ?? (jevFactors && typeof jevFactors.complete === "number" ? jevFactors.complete : null);

    let autoReason = explainReason(proofCode);
    if (matched?.row.event === "merge.auto" && jevP !== null) {
      const files = num(matched.data.files_count);
      const lines = num(matched.data.lines);
      autoReason = `Auto-merged: Jev risk p=${jevP.toFixed(2)}${files !== null ? `, ${files} file${files === 1 ? "" : "s"}` : ""}${lines !== null ? `, ${lines} lines` : ""}`;
    } else if (matched?.row.event === "deploy.auto" && jevP !== null) {
      const env = str(matched.data.env) ?? "production";
      autoReason = `Auto-approved ${env}: Jev risk p=${jevP.toFixed(2)}, prod plan matched dev`;
    }

    const summary = buildSummary(kind, command, null, extractWhatFromText(message), {
      ...meta,
      cleanup_kind: cleanupKind,
      cleanup_target: str(matched?.data.target),
      request_id: null,
      sha: str(a.data.head_sha) ?? str(matched?.data.head_sha),
    });

    allRows.push({
      id: `a:${a.row.seq}`,
      seq: a.row.seq,
      time: a.row.time,
      outcome: failed ? "failed" : "auto",
      kind,
      summary,
      command,
      why: str(a.data.reason) ?? extractWhyFromText(message) ?? str(a.data.what),
      auto_reason: autoReason,
      auto_code: proofCode,
      asked_after_skip: false,
      jev_p: jevP,
      jev_complete: jevComplete,
      jev_factors: jevFactors,
      channel: "auto",
      grant_seq: null,
      token_id: null,
      offer_id: null,
      request_id: null,
      session_id: a.row.session_id,
      session_slug: slugOf(a.row.session_id),
      repo: meta.repo,
      pr: meta.pr,
      run_id: meta.run_id,
      branch: meta.branch,
      links: buildLinks(meta.repo, meta.pr, meta.run_id),
      error,
    });
  }

  // 2b. Any standalone merge.auto / deploy.auto / cleanup.auto not already paired with command.approved.
  for (const m of autoEvents) {
    if (m.row.time < since || usedAutoEventSeqs.has(m.row.seq)) continue;
    const isMerge = m.row.event === "merge.auto";
    const isDeploy = m.row.event === "deploy.auto";
    const cleanupKind = m.row.event === "cleanup.auto" ? str(m.data.kind) : null;
    const kind: ApprovalKind = isMerge ? "merge" : isDeploy ? "deploy" : "cleanup";
    const meta = parseRepoPrRun(null, null, m.data);
    const proofCode = str(m.data.proof) ?? (isMerge ? "merge_auto" : isDeploy ? "deploy_auto" : "auto");
    const jevP = num(m.data.p);
    const jevComplete = num(m.data.complete);
    const jevFactors = parseFactors(m.data.factors);

    let autoReason = explainReason(proofCode);
    if (isMerge && jevP !== null) autoReason = `Auto-merged: Jev risk p=${jevP.toFixed(2)}`;
    if (isDeploy && jevP !== null) autoReason = `Auto-approved ${meta.env ?? "production"}: Jev risk p=${jevP.toFixed(2)}`;

    const summary = buildSummary(kind, null, str(m.data.target), null, {
      ...meta,
      cleanup_kind: cleanupKind,
      cleanup_target: str(m.data.target),
      request_id: null,
      sha: str(m.data.head_sha),
    });

    allRows.push({
      id: `ae:${m.row.seq}`,
      seq: m.row.seq,
      time: m.row.time,
      outcome: "auto",
      kind,
      summary,
      command: str(m.data.target),
      why: str(m.row.reason),
      auto_reason: autoReason,
      auto_code: proofCode,
      asked_after_skip: false,
      jev_p: jevP,
      jev_complete: jevComplete,
      jev_factors: jevFactors,
      channel: "auto",
      grant_seq: null,
      token_id: null,
      offer_id: null,
      request_id: null,
      session_id: m.row.session_id,
      session_slug: slugOf(m.row.session_id),
      repo: meta.repo,
      pr: meta.pr,
      run_id: meta.run_id,
      branch: meta.branch,
      links: buildLinks(meta.repo, meta.pr, meta.run_id),
      error: null,
    });
  }

  // 3. Explicit declines (command.declined, elicit.declined).
  for (const d of explicitDeclines) {
    if (d.row.time < since) continue;
    const command = str(d.data.command) ?? stripCmdTarget(str(d.data.target));
    const message = str(d.data.message);
    const meta = parseRepoPrRun(command, message, d.data);
    const kind = classifyKind(command, d.data.action === "harness-apply" ? "harness" : null, null, str(d.data.target), message);
    const skip = findSkip(d.row.session_id, d.row.time, meta);
    const skipCode = str(skip?.data.reason) ?? message?.match(/AUTO:\s*skipped\s*[—-]\s*([a-z0-9_]+)/i)?.[1] ?? null;

    const summary = buildSummary(kind, command, str(d.data.target), extractWhatFromText(message), {
      ...meta,
      cleanup_kind: null,
      cleanup_target: null,
      request_id: null,
      sha: null,
    });

    allRows.push({
      id: `d:${d.row.seq}`,
      seq: d.row.seq,
      time: d.row.time,
      outcome: "declined",
      kind,
      summary,
      command,
      why: extractWhyFromText(message) ?? str(d.row.reason),
      auto_reason: explainReason(skipCode),
      auto_code: skipCode,
      asked_after_skip: Boolean(skip || skipCode),
      jev_p: num(skip?.data.p),
      jev_complete: num(skip?.data.complete),
      jev_factors: parseFactors(skip?.data.factors),
      channel: d.row.event === "elicit.declined" ? "elicit" : str(d.data.response) ?? "elicit",
      grant_seq: null,
      token_id: null,
      offer_id: null,
      request_id: null,
      session_id: d.row.session_id,
      session_slug: slugOf(d.row.session_id),
      repo: meta.repo,
      pr: meta.pr,
      run_id: meta.run_id,
      branch: meta.branch,
      links: buildLinks(meta.repo, meta.pr, meta.run_id),
      error: null,
    });
  }

  // 3b. Question-tool offers answered "No" with no matching grant.
  for (const [sid, noAnswers] of questionNoBySession) {
    const offers = offersBySession.get(sid);
    if (!offers?.length) continue;
    for (const ans of noAnswers) {
      if (ans.row.time < since) continue;
      // Find the closest preceding un-granted offer in this session within 10 minutes.
      let matchedOffer: Parsed | null = null;
      for (let i = offers.length - 1; i >= 0; i--) {
        const o = offers[i];
        const oid = str(o.data.offer_id);
        if (oid && grantedOfferIds.has(oid)) continue;
        const dt = ans.row.time - o.row.time;
        if (dt >= 0 && dt <= 10 * 60_000) {
          matchedOffer = o;
          if (oid) grantedOfferIds.add(oid); // consume so one offer cannot match twice
          break;
        }
      }
      if (!matchedOffer) continue;
      const target = str(matchedOffer.data.target);
      const command = stripCmdTarget(target);
      const question = str(matchedOffer.data.question);
      const meta = parseRepoPrRun(command, question, matchedOffer.data);
      const kind = classifyKind(command, str(matchedOffer.data.kind), null, target, question);
      const skip = findSkip(sid, matchedOffer.row.time, meta);
      const skipCode = str(skip?.data.reason) ?? question?.match(/AUTO:\s*skipped\s*[—-]\s*([a-z0-9_]+)/i)?.[1] ?? null;

      allRows.push({
        id: `q:${ans.row.seq}`,
        seq: ans.row.seq,
        time: ans.row.time,
        outcome: "declined",
        kind,
        summary: buildSummary(kind, command, target, extractWhatFromText(question), {
          ...meta,
          cleanup_kind: null,
          cleanup_target: null,
          request_id: str(matchedOffer.data.request_id),
          sha: null,
        }),
        command,
        why: extractWhyFromText(question),
        auto_reason: explainReason(skipCode),
        auto_code: skipCode,
        asked_after_skip: Boolean(skip || skipCode),
        jev_p: num(skip?.data.p),
        jev_complete: num(skip?.data.complete),
        jev_factors: parseFactors(skip?.data.factors),
        channel: "question",
        grant_seq: null,
        token_id: null,
        offer_id: str(matchedOffer.data.offer_id),
        request_id: str(matchedOffer.data.request_id),
        session_id: sid,
        session_slug: slugOf(sid),
        repo: meta.repo,
        pr: meta.pr,
        run_id: meta.run_id,
        branch: meta.branch,
        links: buildLinks(meta.repo, meta.pr, meta.run_id),
        error: null,
      });
    }
  }

  // Sort newest first.
  allRows.sort((a, b) => b.time - a.time || b.seq - a.seq);

  const counts: ApprovalsCounts = {
    approved: 0,
    declined: 0,
    auto: 0,
    failed: 0,
    asked_after_skip: 0,
    taps_saved: 0,
  };
  for (const r of allRows) {
    counts[r.outcome] += 1;
    if (r.asked_after_skip) counts.asked_after_skip += 1;
  }
  counts.taps_saved = counts.auto;

  const days = buildDayBuckets(since, now, allRows);
  const truncated = allRows.length > limit;
  const rows = truncated ? allRows.slice(0, limit) : allRows;

  return {
    since,
    until: now,
    counts,
    days,
    rows,
    total: allRows.length,
    truncated,
  };
}
