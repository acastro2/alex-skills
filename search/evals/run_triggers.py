#!/usr/bin/env python3
"""Run isolated trigger evals for the `search` skill description.

Measures how often Claude selects `search` (vs 10 competing skills or no skill)
without user hooks or user skills leaking in.

    python3 -I run_triggers.py \
        --desc new=/path/to/new/search/SKILL.md \
        --desc old=/path/to/old/search/SKILL.md \
        --out /tmp/claude-502/trig --runs 3

    python3 -I run_triggers.py --desc new=... --probe          # verify skill isolation
    python3 -I run_triggers.py --desc new=... --out ... --dry-run

Each run creates a fresh temp project directory with `.claude/skills/<name>/SKILL.md`
for `search` (from `--desc`) and the 10 competitors copied byte-for-byte from this repo:
jev, archeologist, m365, browser-control, coding, desk, reviewer, oreilly-answers,
triage, ticket-writer.

`claude -p` runs with `--strict-mcp-config`, `--tools Skill,Read`,
`--setting-sources project`, `--settings '{"enabledPlugins":{"cc-plugin-plugin-authoring@builtin":false}}'`,
`CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1`, `--output-format stream-json`, `--verbose`,
`--include-partial-messages`, and `--no-session-persistence`, in its own process group.

Isolation notes:
- `--setting-sources project` excludes user hooks, user settings, and user skills under `~/.claude/skills/`.
- `CLAUDE_CODE_DISABLE_BUNDLED_SKILLS=1` removes Claude Code's 14 built-in bundled skills.
- `--settings '{"enabledPlugins":{"cc-plugin-plugin-authoring@builtin":false}}'` disables the
  built-in `plugin-authoring` plugin skill. Together these leave `available_skills` with
  only `search` and the 10 competitors (verified by `--probe`).

The process is killed as soon as the first Skill call, first non-Skill tool call, or
final result arrives, and on timeout.
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import select
import shutil
import signal
import subprocess
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
REPO_ROOT = os.path.dirname(os.path.dirname(HERE))

COMPETITORS = (
    "jev",
    "archeologist",
    "m365",
    "browser-control",
    "coding",
    "desk",
    "reviewer",
    "oreilly-answers",
    "triage",
    "ticket-writer",
)
EXPECTED_SKILLS = frozenset(("search", *COMPETITORS))

PROBE_QUERY = (
    "List the exact names of every skill in your available_skills list, "
    "comma separated. Do not call any tool."
)


def setup_project(search_skill_md: str) -> str:
    """Create a fresh temp project dir with search + 10 competitor SKILL.md files."""
    work = tempfile.mkdtemp(prefix="trigger-eval-")
    skills_dir = os.path.join(work, ".claude", "skills")

    search_dst = os.path.join(skills_dir, "search")
    os.makedirs(search_dst, exist_ok=True)
    shutil.copyfile(search_skill_md, os.path.join(search_dst, "SKILL.md"))

    for name in COMPETITORS:
        src = os.path.join(REPO_ROOT, name, "SKILL.md")
        if not os.path.isfile(src):
            shutil.rmtree(work, ignore_errors=True)
            raise FileNotFoundError(f"Competitor SKILL.md missing: {src}")
        dst = os.path.join(skills_dir, name)
        os.makedirs(dst, exist_ok=True)
        shutil.copyfile(src, os.path.join(dst, "SKILL.md"))

    return work


def build_cmd(query: str, model: str, *, include_partial: bool = True) -> list[str]:
    cmd = [
        "claude",
        "-p",
        query,
        "--model",
        model,
        "--strict-mcp-config",
        "--tools",
        "Skill,Read",
        "--setting-sources",
        "project",
        "--settings",
        '{"enabledPlugins":{"cc-plugin-plugin-authoring@builtin":false}}',
        "--output-format",
        "stream-json",
        "--verbose",
        "--no-session-persistence",
    ]
    if include_partial:
        cmd.append("--include-partial-messages")
    return cmd


def build_env() -> dict[str, str]:
    env = os.environ.copy()
    env.pop("CLAUDECODE", None)
    env["CLAUDE_CODE_DISABLE_BUNDLED_SKILLS"] = "1"
    return env


def _kill_proc(proc: subprocess.Popen[bytes]) -> None:
    try:
        os.killpg(proc.pid, signal.SIGKILL)
    except ProcessLookupError:
        pass
    try:
        if proc.poll() is None:
            proc.wait(timeout=5)
    except subprocess.TimeoutExpired:
        pass
    for pipe in (proc.stdout, proc.stderr):
        if pipe is not None:
            try:
                pipe.close()
            except OSError:
                pass


def run_one(query: str, search_skill_md: str, model: str, timeout: int) -> dict:
    """Run one query and stop on the first Skill call, non-Skill tool call, or result."""
    work = setup_project(search_skill_md)
    cmd = build_cmd(query, model, include_partial=True)
    proc = subprocess.Popen(
        cmd,
        cwd=work,
        env=build_env(),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )

    first_skill: str | None = None
    cost_usd: float | None = None
    error: str | None = None
    pending_tool: str | None = None
    accumulated_json = ""
    buffer = ""
    done = False
    start = time.monotonic()

    try:
        assert proc.stdout is not None
        fd = proc.stdout.fileno()
        while not done:
            remaining = timeout - (time.monotonic() - start)
            if remaining <= 0:
                error = "timeout"
                break

            ready, _, _ = select.select([fd], [], [], min(1.0, remaining))
            if not ready:
                if proc.poll() is not None:
                    break
                continue

            chunk = os.read(fd, 8192)
            if not chunk:
                break
            buffer += chunk.decode("utf-8", errors="replace")

            while "\n" in buffer and not done:
                line, buffer = buffer.split("\n", 1)
                line = line.strip()
                if not line:
                    continue
                try:
                    event = json.loads(line)
                except json.JSONDecodeError:
                    continue

                etype = event.get("type")
                if etype == "stream_event":
                    se = event.get("event", {})
                    se_type = se.get("type", "")
                    if se_type == "content_block_start":
                        cb = se.get("content_block", {})
                        if cb.get("type") == "tool_use":
                            tool_name = cb.get("name", "")
                            if tool_name == "Skill":
                                pending_tool = "Skill"
                                accumulated_json = ""
                            else:
                                # First tool call is not Skill: stop early.
                                done = True
                    elif se_type == "content_block_delta" and pending_tool == "Skill":
                        delta = se.get("delta", {})
                        if delta.get("type") == "input_json_delta":
                            accumulated_json += delta.get("partial_json", "")
                            try:
                                parsed = json.loads(accumulated_json)
                            except json.JSONDecodeError:
                                parsed = None
                            if isinstance(parsed, dict) and parsed.get("skill"):
                                first_skill = str(parsed["skill"])
                                done = True
                    elif se_type == "content_block_stop" and pending_tool == "Skill":
                        try:
                            parsed = json.loads(accumulated_json)
                        except json.JSONDecodeError:
                            parsed = {}
                        if isinstance(parsed, dict) and parsed.get("skill"):
                            first_skill = str(parsed["skill"])
                        done = True

                elif etype == "assistant":
                    msg = event.get("message", {})
                    for item in msg.get("content", []):
                        if item.get("type") == "tool_use":
                            if item.get("name") == "Skill":
                                inp = item.get("input", {})
                                if isinstance(inp, dict) and inp.get("skill"):
                                    first_skill = str(inp["skill"])
                            done = True
                            break

                elif etype == "result":
                    if "total_cost_usd" in event:
                        cost_usd = event["total_cost_usd"]
                    if event.get("is_error"):
                        error = str(event.get("result") or "error")
                    done = True
    finally:
        _kill_proc(proc)
        shutil.rmtree(work, ignore_errors=True)

    return {
        "triggered_search": first_skill == "search",
        "first_skill": first_skill,
        "cost_usd": cost_usd,
        "error": error,
    }


def run_probe(search_skill_md: str, model: str, timeout: int) -> int:
    """Run one isolation probe and check that available_skills has only search + 10 competitors."""
    work = setup_project(search_skill_md)
    cmd = build_cmd(PROBE_QUERY, model, include_partial=False)
    proc = subprocess.Popen(
        cmd,
        cwd=work,
        env=build_env(),
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        start_new_session=True,
    )
    reply = ""
    err_text = ""
    try:
        try:
            out_bytes, err_bytes = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            _kill_proc(proc)
            print("probe timeout", file=sys.stderr)
            return 1
        err_text = err_bytes.decode("utf-8", errors="replace")
        for line in out_bytes.decode("utf-8", errors="replace").splitlines():
            line = line.strip()
            if not line:
                continue
            try:
                event = json.loads(line)
            except json.JSONDecodeError:
                continue
            if event.get("type") == "result":
                reply = str(event.get("result") or "")
            elif event.get("type") == "assistant" and not reply:
                parts = [
                    c.get("text", "")
                    for c in event.get("message", {}).get("content", [])
                    if c.get("type") == "text"
                ]
                if parts:
                    reply = "".join(parts)
    finally:
        _kill_proc(proc)
        shutil.rmtree(work, ignore_errors=True)

    print(reply)
    if not reply:
        print(f"probe returned empty reply (stderr: {err_text[-400:]})", file=sys.stderr)
        return 1

    found = {s.strip().strip("`") for s in reply.replace("\n", ",").split(",") if s.strip()}
    extra = sorted(found - EXPECTED_SKILLS)
    missing = sorted(EXPECTED_SKILLS - found)
    if not extra and not missing:
        print(f"PROBE PASS: exact match ({len(found)} skills)", file=sys.stderr)
        return 0
    print(f"PROBE FAIL: extra={extra} missing={missing}", file=sys.stderr)
    return 1


def parse_descs(raw_specs: list[str]) -> dict[str, str]:
    descs: dict[str, str] = {}
    for spec in raw_specs:
        if "=" not in spec:
            raise ValueError(f"invalid --desc (want label=/path/SKILL.md): {spec}")
        label, raw_path = spec.split("=", 1)
        path = os.path.expanduser(raw_path)
        if not os.path.isfile(path):
            raise ValueError(f"SKILL.md not found: {label}={path}")
        descs[label] = path
    return descs


def main() -> int:
    ap = argparse.ArgumentParser(description="Run isolated trigger evals for the search skill")
    ap.add_argument("--desc", action="append", required=True, help="label=/path/to/SKILL.md (repeatable)")
    ap.add_argument("--out", help="Output directory for trigger-results.json")
    ap.add_argument("--runs", type=int, default=3)
    ap.add_argument("--model", default="sonnet")
    ap.add_argument("--timeout", type=int, default=120)
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--only", type=int, action="append", help="Query id to run; repeatable")
    ap.add_argument("--dry-run", action="store_true", help="List jobs and exit; no claude call")
    ap.add_argument("--probe", action="store_true", help="Run one isolation probe for the first --desc")
    args = ap.parse_args()

    try:
        descs = parse_descs(args.desc)
    except ValueError as exc:
        print(str(exc), file=sys.stderr)
        return 2

    if args.probe:
        first_path = next(iter(descs.values()))
        return run_probe(first_path, args.model, args.timeout)

    if not args.out:
        print("--out is required unless --probe is set", file=sys.stderr)
        return 2

    with open(os.path.join(HERE, "trigger.json"), encoding="utf-8") as f:
        queries = json.load(f)
    if args.only:
        only_set = set(args.only)
        queries = [q for q in queries if q["id"] in only_set]

    jobs = [
        (q, label, path, r)
        for q in queries
        for label, path in descs.items()
        for r in range(1, args.runs + 1)
    ]
    if args.dry_run:
        for q, label, _, r in jobs:
            print(f"query {q['id']} {label} run {r}")
        print(f"dry run: {len(jobs)} jobs, no claude call")
        return 0

    raw_runs: dict[tuple[int, str], list[tuple[int, dict]]] = {}
    with cf.ThreadPoolExecutor(max_workers=args.jobs) as pool:
        futs = {
            pool.submit(run_one, q["query"], path, args.model, args.timeout): (q, label, r)
            for q, label, path, r in jobs
        }
        for fut in cf.as_completed(futs):
            q, label, r = futs[fut]
            res = fut.result()
            raw_runs.setdefault((q["id"], label), []).append((r, res))
            print(
                f"query {q['id']} {label} run {r}: first_skill={res['first_skill']} "
                f"error={res['error']}",
                flush=True,
            )

    by_label: dict[str, list[dict]] = {label: [] for label in descs}
    summaries: dict[str, dict] = {}

    for label in descs:
        tp = fp = fn = tn = 0
        for q in queries:
            all_runs = [res for _, res in sorted(raw_runs.get((q["id"], label), []))]
            # An errored run (timeout, rate limit) says nothing about triggering: drop it,
            # so a failed should-not-trigger run cannot count as a pass.
            runs_sorted = [r for r in all_runs if not r.get("error")]
            errors = [r["error"] for r in all_runs if r.get("error")]
            n = len(runs_sorted)
            trigger_count = sum(1 for r in runs_sorted if r["triggered_search"])
            trigger_rate = trigger_count / n if n else 0.0
            should_trigger = bool(q["should_trigger"])
            pred_pos = trigger_rate >= 0.5
            passed = pred_pos if should_trigger else not pred_pos
            if not n:
                pass  # no verdict: counted in no bucket
            elif should_trigger and pred_pos:
                tp += 1
            elif not should_trigger and pred_pos:
                fp += 1
            elif should_trigger and not pred_pos:
                fn += 1
            else:
                tn += 1

            entry = {
                "id": q["id"],
                "query": q["query"],
                "should_trigger": should_trigger,
                "expect_skill": q.get("expect_skill"),
                "runs": n,
                "trigger_count": trigger_count,
                "trigger_rate": trigger_rate,
                "first_skill": [r["first_skill"] for r in runs_sorted],
                "passed": passed,
                "cost_usd": [r["cost_usd"] for r in runs_sorted],
                "errors": errors,
            }
            if not n:  # every run errored: no verdict, and the summary must say so
                entry["passed"] = None
            by_label[label].append(entry)

        total = len(queries)
        passed_n = tp + tn
        precision = tp / (tp + fp) if (tp + fp) else 0.0
        recall = tp / (tp + fn) if (tp + fn) else 0.0
        summaries[label] = {
            "passed": passed_n,
            "total": total,
            "tp": tp,
            "fp": fp,
            "fn": fn,
            "tn": tn,
            "precision": precision,
            "recall": recall,
        }

    out_dir = os.path.expanduser(args.out)
    os.makedirs(out_dir, exist_ok=True)
    out_path = os.path.join(out_dir, "trigger-results.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(
            {
                "model": args.model,
                "runs_per_query": args.runs,
                "competitors": list(COMPETITORS),
                "summary": summaries,
                "results": by_label,
            },
            f,
            indent=2,
        )

    for label, s in summaries.items():
        print(
            f"{label}: {s['passed']}/{s['total']} passed | "
            f"precision={s['precision']:.2f} ({s['tp']}/{s['tp'] + s['fp']}) "
            f"recall={s['recall']:.2f} ({s['tp']}/{s['tp'] + s['fn']})"
        )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
