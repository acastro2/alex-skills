#!/usr/bin/env python3
"""Run whole-skill routing evals for `search` via `opencode --standalone run`.

    python3 -I run_routing_opencode.py \
        --model cursor/gemini-4-hydrogen#High \
        --skill new=/path/to/snapshot/new/search \
        --skill old=/path/to/snapshot/old/search \
        --out ~/.agents/skill-workspace/alex-skills/search/iteration-N --runs 2
    python3 -I run_routing_opencode.py --model cursor/gemini-4-hydrogen#High --probe

Each run gets its own temp folder holding the skill copy at `guide/` and an isolated
`XDG_CONFIG_HOME` with a minimal OpenCode config: only `cursor-opencode-provider` loaded,
all MCP servers/skills/websearch denied by policy, and a custom `eval` agent that allows
only `read`. `opencode --standalone run --format json --archived` runs in its own process
group and is killed with the group on timeout. Output matches `run_routing.py` so
`grade_routing.py` grades it unchanged.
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
import time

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

PROBE_PROMPT = (
    "List every tool and every MCP server and every skill you can see, by exact name. "
    "Call no tool."
)

ISOLATED_CONFIG = {
    "$schema": "https://opencode.ai/config.json",
    "share": "disabled",
    "warming": False,
    "update": "disable",
    "snapshots": False,
    "plugins": ["cursor-opencode-provider"],
    "policies": [
        {"action": "mcp.use", "resource": "*", "effect": "deny"},
        {"action": "skill.use", "resource": "*", "effect": "deny"},
        {"action": "websearch.use", "resource": "*", "effect": "deny"},
    ],
    "default_agent": "eval",
    "agents": {
        "eval": {
            "mode": "primary",
            "permissions": [
                {"action": "*", "resource": "*", "effect": "deny"},
                {"action": "read", "resource": "*", "effect": "allow"},
            ],
        },
    },
}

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


def parse_event_stream(out: str) -> tuple[str, list[str], float | None, int | None, str | None]:
    """Parse `opencode run --format json` JSONL into (text, tool_calls, cost_usd, num_turns, error)."""
    texts: list[str] = []
    tool_calls: list[str] = []
    cost_total = 0.0
    saw_cost = False
    turns = 0
    errors: list[str] = []

    for line in out.splitlines():
        line = line.strip()
        if not line or not line.startswith("{"):
            continue
        try:
            ev = json.loads(line)
        except json.JSONDecodeError:
            continue
        if not isinstance(ev, dict):
            continue
        etype = ev.get("type")
        part = ev.get("part") if isinstance(ev.get("part"), dict) else {}

        if etype == "text":
            t = part.get("text")
            if isinstance(t, str) and t:
                texts.append(t)
        elif etype in ("tool_use", "tool") or part.get("type") == "tool":
            name = part.get("tool") or part.get("name") or ev.get("tool")
            if isinstance(name, str) and name:
                tool_calls.append(name)
        elif etype == "step_finish":
            turns += 1
            c = part.get("cost")
            if isinstance(c, (int, float)):
                cost_total += float(c)
                saw_cost = True
        elif etype == "error":
            err_obj = ev.get("error")
            if isinstance(err_obj, dict):
                msg = err_obj.get("message") or json.dumps(err_obj)
            else:
                msg = str(err_obj or ev.get("message") or line)
            errors.append(msg)

    return (
        "\n".join(texts),
        tool_calls,
        cost_total if saw_cost else None,
        turns or None,
        "; ".join(errors) if errors else None,
    )


def run_one(prompt: str, skill_dir: str | None, model: str, timeout: int, *, wrap: bool = True) -> dict:
    work = tempfile.mkdtemp(prefix="routing-eval-oc-")
    if skill_dir is not None:
        # Exclude evals/ so a live skill folder never leaks its own evals into the temp dir.
        shutil.copytree(
            skill_dir,
            os.path.join(work, "guide"),
            ignore=shutil.ignore_patterns("evals", "__pycache__"),
        )
    xdg_cfg = os.path.join(work, "xdg")
    oc_cfg_dir = os.path.join(xdg_cfg, "opencode")
    os.makedirs(oc_cfg_dir, exist_ok=True)
    with open(os.path.join(oc_cfg_dir, "opencode.jsonc"), "w") as f:
        json.dump(ISOLATED_CONFIG, f, indent=2)

    env = os.environ.copy()
    env["XDG_CONFIG_HOME"] = xdg_cfg
    env["OPENCODE_DISABLE_CLAUDE_CODE"] = "1"
    env["OPENCODE_DISABLE_CLAUDE_CODE_PROMPT"] = "1"
    env["OPENCODE_DISABLE_PROJECT_CONFIG"] = "1"

    cmd = [
        "opencode",
        "--standalone",
        "run",
        "--model", model,
        "--agent", "eval",
        "--format", "json",
        "--archived",
        (WRAPPER + prompt) if wrap else prompt,
    ]
    t0 = time.monotonic()
    try:
        proc = subprocess.Popen(
            cmd,
            cwd=work,
            env=env,
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
            text=True,
            start_new_session=True,
        )
        try:
            out, err = proc.communicate(timeout=timeout)
        except subprocess.TimeoutExpired:
            os.killpg(proc.pid, signal.SIGKILL)
            proc.communicate()
            return {
                "output": "",
                "calls": [],
                "tool_calls": [],
                "cost_usd": None,
                "duration_ms": int((time.monotonic() - t0) * 1000),
                "num_turns": None,
                "error": "timeout",
            }
    finally:
        shutil.rmtree(work, ignore_errors=True)

    duration_ms = int((time.monotonic() - t0) * 1000)
    text, tool_calls, cost_usd, num_turns, stream_err = parse_event_stream(out)
    error = stream_err
    if not text and proc.returncode != 0 and not error:
        error = (err or out)[-400:]
    elif not text and not error:
        error = (err or out or "empty output")[-400:]

    return {
        "output": text,
        "calls": parse_calls(text),
        "tool_calls": tool_calls,
        "cost_usd": cost_usd,
        "duration_ms": duration_ms,
        "num_turns": num_turns,
        "error": error,
    }


def main() -> int:
    ap = argparse.ArgumentParser()
    ap.add_argument("--skill", action="append", help="label=/path/to/skill-dir")
    ap.add_argument("--out")
    ap.add_argument("--runs", type=int, default=2)
    ap.add_argument("--model", help="provider/model#variant (required)")
    ap.add_argument("--timeout", type=int, default=300)
    ap.add_argument("--jobs", type=int, default=4)
    ap.add_argument("--only", type=int, action="append", help="eval id to run; repeatable")
    ap.add_argument("--dry-run", action="store_true", help="print the job list and exit; no opencode call")
    ap.add_argument("--probe", action="store_true", help="run one isolation probe and print reply + tool_calls")
    args = ap.parse_args()

    if args.probe:
        model = args.model or "cursor/gemini-4-hydrogen#High"
        res = run_one(PROBE_PROMPT, None, model, args.timeout, wrap=False)
        print("=== PROBE REPLY ===")
        print(res["output"])
        print("=== TOOL CALLS ===")
        print(json.dumps(res["tool_calls"]))
        if res["error"]:
            print("=== ERROR ===", file=sys.stderr)
            print(res["error"], file=sys.stderr)
            return 1
        return 0

    if not args.model:
        ap.error("--model is required (e.g. cursor/gemini-4-hydrogen#High)")
    if not args.skill:
        ap.error("--skill is required unless --probe is set")
    if not args.out:
        ap.error("--out is required unless --probe is set")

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
        print(f"dry run: {len(jobs)} jobs, no opencode call")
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
                f"tool_calls={res.get('tool_calls')} error={res.get('error')}",
                flush=True,
            )
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
