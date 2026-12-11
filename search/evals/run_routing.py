#!/usr/bin/env python3
"""Run whole-skill routing evals for `search`: each prompt, under each skill version, N times.

    python3 -I run_routing.py \
        --skill new=/path/to/snapshot/new/search \
        --skill old=/path/to/snapshot/old/search \
        --out ~/.agents/skill-workspace/alex-skills/search/iteration-N --runs 2
    python3 -I run_routing.py --skill new=... --out ... --dry-run   # list the jobs, no claude call

Each run gets its own empty folder holding the skill directory at `guide/` (`guide/SKILL.md`
and `guide/references/*.md`), so nothing in the path reveals which version it reads.
`claude -p` runs with --strict-mcp-config and Read as the only tool, in its own process
group, and is killed with the group on timeout. No Exa or Context7 call is ever made: the
model writes each tool call as a json block. grade_routing.py grades tool choice in code
and judgment expectations with Jev (see README.md).
"""
from __future__ import annotations

import argparse
import concurrent.futures as cf
import json
import os
import re
import shutil
import signal
import subprocess
import sys
import tempfile

HERE = os.path.dirname(os.path.abspath(__file__))

WRAPPER = (
    "Read guide/SKILL.md first and follow it; read only the references it tells you to. "
    "Today is 2026-12-11. No search, fetch, Exa, or Context7 tool is connected here: "
    "do not try to call one, and call no tool except Read. Write each tool call you would "
    "make as its own ```json block of the form {\"tool\": \"<exact tool name, e.g. "
    "web_search_exa, web_search_advanced_exa, web_fetch_exa, agent_run, or a shell command "
    "for the Context7 CLI as {\\\"tool\\\": \\\"shell\\\", \\\"command\\\": ...}>\", "
    "\"arguments\": {...}} (one block per call; use no other json blocks). Then write what "
    "you would tell the user.\n\nTask:\n"
)

FENCE = re.compile(r"(?:```|~~~)json\s*\n(.*?)(?:```|~~~)", re.S | re.I)


def parse_calls(text: str) -> list[dict]:
    """Parse each fenced json block; keep unparseable or non-object blocks as {"_raw": text}."""
    calls: list[dict] = []
    for raw in FENCE.findall(text):
        try:
            obj = json.loads(raw)
        except json.JSONDecodeError:
            calls.append({"_raw": raw.strip()})
            continue
        calls.append(obj if isinstance(obj, dict) else {"_raw": raw.strip()})
    return calls


def run_one(prompt: str, skill_dir: str, model: str, timeout: int) -> dict:
    work = tempfile.mkdtemp(prefix="routing-eval-")
    # Exclude evals/ so a live skill folder never leaks its own evals into the temp dir.
    shutil.copytree(
        skill_dir,
        os.path.join(work, "guide"),
        ignore=shutil.ignore_patterns("evals", "__pycache__"),
    )
    cmd = [
        "claude", "-p", WRAPPER + prompt,
        "--model", model,
        "--strict-mcp-config",
        "--tools", "Read",
        "--output-format", "json",
        "--no-session-persistence",
        "--setting-sources",  # user hooks and settings must not leak in: a Stop hook
        "project",            # forced an extra turn and hid the calls (iteration 3)
    ]
    try:
        proc = subprocess.Popen(
            cmd, cwd=work, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, start_new_session=True,
        )
        try:
            out, err = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate()
            return {
                "output": "", "calls": [], "cost_usd": None,
                "duration_ms": None, "num_turns": None, "error": "timeout",
            }
    finally:
        shutil.rmtree(work, ignore_errors=True)
    try:
        data = json.loads(out)
    except json.JSONDecodeError:
        return {
            "output": "", "calls": [], "cost_usd": None,
            "duration_ms": None, "num_turns": None, "error": (err or out)[-400:],
        }
    text = data.get("result", "")
    return {
        "output": text,
        "calls": parse_calls(text),
        "cost_usd": data.get("total_cost_usd"),
        "duration_ms": data.get("duration_ms"),
        "num_turns": data.get("num_turns"),
        "error": None,
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--skill", action="append", required=True, help="label=/path/to/skill-dir")
    ap.add_argument("--out", required=True)
    ap.add_argument("--runs", type=int, default=2)
    ap.add_argument("--model", default="sonnet")
    ap.add_argument("--timeout", type=int, default=300)
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--only", type=int, action="append", help="eval id to run; repeatable")
    ap.add_argument("--dry-run", action="store_true", help="print the job list and exit; no claude call")
    args = ap.parse_args()

    evals = json.load(open(os.path.join(HERE, "routing.json")))["evals"]
    if args.only:
        evals = [e for e in evals if e["id"] in args.only]

    skills: dict[str, str] = {}
    for spec in args.skill:
        if "=" not in spec:
            print(f"invalid --skill (want label=/path/to/dir): {spec}", file=sys.stderr)
            return 2
        label, raw_path = spec.split("=", 1)
        path = os.path.expanduser(raw_path)
        if not os.path.isdir(path) or not os.path.isfile(os.path.join(path, "SKILL.md")):
            print(f"skill dir missing SKILL.md: {label}={path}", file=sys.stderr)
            return 2
        skills[label] = path

    jobs = [
        (e, label, path, r)
        for e in evals
        for label, path in skills.items()
        for r in range(1, args.runs + 1)
    ]
    if args.dry_run:
        for e, label, _, r in jobs:
            print(f"eval {e['id']} {label} run {r}")
        print(f"dry run: {len(jobs)} jobs, no claude call")
        return 0

    with cf.ThreadPoolExecutor(args.jobs) as pool:
        futures = {
            pool.submit(run_one, e["prompt"], path, args.model, args.timeout): (e, label, r)
            for e, label, path, r in jobs
        }
        for fut in cf.as_completed(futures):
            e, label, r = futures[fut]
            res = fut.result()
            d = os.path.join(
                os.path.expanduser(args.out), f"eval-{e['id']}-{e['name']}", label, f"run-{r}"
            )
            os.makedirs(d, exist_ok=True)
            with open(os.path.join(d, "result.json"), "w") as f:
                json.dump(res, f, indent=1)
            print(
                f"eval {e['id']} {label} run {r}: calls={len(res.get('calls') or [])} "
                f"error={res.get('error')}",
                flush=True,
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
