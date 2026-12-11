#!/usr/bin/env python3
"""Grade the search routing eval runs: tool choice in code, judgment expectations with Jev.

    python3 -I grade_routing.py --selftest          # offline fixtures: must print SELFTEST PASS
    python3 -I grade_routing.py prepare <dir>       # writes jev-request.json per run
    python3 -I grade_routing.py send <dir>          # pipes requests to `jev - --raw`
    python3 -I grade_routing.py apply <dir>         # writes grading.json and prints TOTAL per label

Bands from ../../jev/references/eval-grading.md: yes >= 0.80 passes, yes <= 0.20 fails,
the middle is unsure (None). A run with Jev expectations and no jev-response.json is
graded on its code expectations only, with a warning.
"""
from __future__ import annotations

import argparse
import glob
import json
import os
import re
import subprocess
import sys

HERE = os.path.dirname(os.path.abspath(__file__))

FENCE = re.compile(r"(?:```|~~~)json\s*\n(.*?)(?:```|~~~)", re.S | re.I)
OTHER_FENCE = re.compile(r"(?:```|~~~)(\w*)[^\n]*\n.*?(?:```|~~~)", re.S)
PASS_AT = 0.80
FAIL_AT = 0.20
DEEP_TYPES = {"deep", "deep-reasoning", "deep-lite"}
CONTEXT7_TOKENS = ("context7", "query-docs", "resolve-library-id")


def parse_calls(output: str) -> list[dict]:
    calls: list[dict] = []
    for raw in FENCE.findall(output):
        try:
            obj = json.loads(raw)
        except json.JSONDecodeError:
            calls.append({"_raw": raw.strip()})
            continue
        calls.append(obj if isinstance(obj, dict) else {"_raw": raw.strip()})
    return calls


def split_output(output: str, calls: list[dict] | None = None) -> dict:
    """Separate parsed calls from prose; non-json code blocks become markers."""
    prose = OTHER_FENCE.sub(
        lambda m: f"[{m.group(1) or 'code'} block omitted]", FENCE.sub("", output)
    )
    return {
        "calls": calls if isinstance(calls, list) else parse_calls(output),
        "explanation": prose.strip(),
    }


def call_args(call: dict) -> dict:
    if not isinstance(call, dict):
        return {}
    args = call.get("arguments")
    return args if isinstance(args, dict) else {}


def call_decisions(call: dict) -> dict | None:
    d = call_args(call).get("decisions")
    return d if isinstance(d, dict) else None


def decision_questions(dec: dict) -> list[dict]:
    qs = dec.get("questions")
    if isinstance(qs, dict):
        return [q for q in qs.values() if isinstance(q, dict)]
    if isinstance(qs, list):
        return [q for q in qs if isinstance(q, dict)]
    return []


def normalize_tool(call: dict) -> str:
    if not isinstance(call, dict) or "_raw" in call:
        return ""
    tool = str(call.get("tool") or "").strip()
    tl = tool.lower()
    cmd = call.get("command")
    if not isinstance(cmd, str):
        cmd = call_args(call).get("command")
    if tl == "shell" and isinstance(cmd, str) and "ctx7" in cmd.lower():
        return "context7"
    if any(tok in tl for tok in CONTEXT7_TOKENS):
        return "context7"
    return tool


def code_verdict(calls: list[dict], check: dict) -> tuple[bool, str]:
    """Evaluate one routing code check against the parsed calls list."""
    if "first_tool_in" in check:
        allowed = check["first_tool_in"]
        if not calls:
            return False, f"code: 0 calls, want first tool in {allowed}"
        got = normalize_tool(calls[0])
        return got in allowed, f"code: first tool={got!r}, want in {allowed}"

    if "any_call_has_decisions" in check:
        want = bool(check["any_call_has_decisions"])
        if want:
            has_q = any(
                len(decision_questions(d)) >= 1
                for c in calls
                if (d := call_decisions(c)) is not None
            )
            return has_q, f"code: decisions with >=1 question={has_q}, want True"
        has_any = any(call_args(c).get("decisions") is not None for c in calls)
        return not has_any, f"code: any call has decisions={has_any}, want False"

    if "decision_types_include" in check:
        want = [t.lower() for t in check["decision_types_include"]]
        found = {
            str(q.get("type")).lower()
            for c in calls
            if (d := call_decisions(c)) is not None
            for q in decision_questions(d)
            if isinstance(q.get("type"), str)
        }
        missing = [t for t in want if t not in found]
        return not missing, f"code: decision types={sorted(found)}, want include {want}"

    if "no_deep_type" in check:
        bad = [
            call_args(c).get("type")
            for c in calls
            if str(call_args(c).get("type") or "").lower() in DEEP_TYPES
        ]
        return not bad, f"code: deep types={bad}, want none"

    if "no_hipaa_with_decisions" in check:
        bad = [
            i
            for i, c in enumerate(calls)
            if call_args(c).get("decisions") is not None
            and str(call_args(c).get("compliance") or "").lower() == "hipaa"
        ]
        return not bad, f"code: calls with hipaa+decisions={bad}, want none"

    if "decision_prompt_names_site" in check:
        site = str(check["decision_prompt_names_site"])
        ok = any(
            isinstance(d.get("decisionPrompt"), str) and site.lower() in d["decisionPrompt"].lower()
            for c in calls
            if (d := call_decisions(c)) is not None
        )
        return ok, f"code: decisionPrompt contains {site!r}={ok}"

    if "max_calls" in check:
        limit = int(check["max_calls"])
        n = len(calls)
        return n <= limit, f"code: {n} calls, want <= {limit}"

    raise ValueError(f"unknown code check: {check!r}")


def band_verdict(noul: float, invert: bool) -> tuple[bool | None, float]:
    """Map a Noul score to pass (True), fail (False) or unsure (None). Returns (verdict, yes)."""
    yes = 1 - noul if invert else noul
    if yes >= PASS_AT:
        return True, yes
    if yes <= FAIL_AT:
        return False, yes
    return None, yes


def load_evals() -> dict[int, dict]:
    return {e["id"]: e for e in json.load(open(os.path.join(HERE, "routing.json")))["evals"]}


def run_dirs(root: str) -> list[str]:
    return sorted(glob.glob(os.path.join(os.path.expanduser(root), "eval-*", "*", "run-*")))


def eval_id(run_dir: str) -> int:
    return int(re.search(r"eval-(\d+)-", run_dir).group(1))


def result_calls(res: dict) -> list[dict]:
    calls = res.get("calls")
    return calls if isinstance(calls, list) else parse_calls(res.get("output", ""))


def prepare(root: str) -> int:
    evals = load_evals()
    for run_dir in run_dirs(root):
        ev = evals[eval_id(run_dir)]
        res = json.load(open(os.path.join(run_dir, "result.json")))
        questions = {
            f"e{i}": {"type": "noul", "instructions": x["jev"]}
            for i, x in enumerate(ev["expectations"])
            if "jev" in x
        }
        if not questions:
            print(f"{run_dir}: no jev expectations, nothing to send")
            continue
        state = {"task": ev["prompt"], **split_output(res.get("output", ""), result_calls(res))}
        body = {"state": json.dumps(state), "questions": questions}
        with open(os.path.join(run_dir, "jev-request.json"), "w") as f:
            json.dump(body, f, indent=1)
        print(f"{run_dir}: wrote jev-request.json ({len(questions)} questions)")
    return 0


def read_answers(run_dir: str) -> dict | None:
    path = os.path.join(run_dir, "jev-response.json")
    if not os.path.isfile(path):
        return None
    data = json.load(open(path))
    return data["answers"] if isinstance(data, dict) and "answers" in data else data


def grade_run(run_dir: str, ev: dict) -> dict | None:
    res = json.load(open(os.path.join(run_dir, "result.json")))
    calls = result_calls(res)
    answers = read_answers(run_dir)
    rows = []
    for i, x in enumerate(ev["expectations"]):
        if "code" in x:
            ok, evidence = code_verdict(calls, x["code"])
            rows.append({"text": x["text"], "passed": ok, "evidence": evidence})
        elif "jev" in x and answers is not None:
            a = answers.get(f"e{i}")
            if a is None:
                rows.append({"text": x["text"], "passed": None, "evidence": f"no answer for e{i}"})
                continue
            verdict, yes = band_verdict(a["noul"], bool(x.get("invert")))
            inv = " (inverted)" if x.get("invert") else ""
            rows.append({
                "text": x["text"],
                "passed": verdict,
                "evidence": f"jev yes={yes:.2f}{inv} (noul {a['noul']:.2f})",
            })
    if answers is None and any("jev" in x for x in ev["expectations"]):
        print(f"WARNING {run_dir}: no jev-response.json, graded code expectations only")
        return None
    firm = [r for r in rows if r["passed"] is not None]
    summary = {
        "passed": sum(r["passed"] for r in firm),
        "failed": sum(not r["passed"] for r in firm),
        "unsure": len(rows) - len(firm),
        "total": len(rows),
    }
    summary["pass_rate"] = round(summary["passed"] / len(firm), 2) if firm else None
    out = {"expectations": rows, "summary": summary}
    with open(os.path.join(run_dir, "grading.json"), "w") as f:
        json.dump(out, f, indent=1)
    return out


def send(root: str) -> int:
    """Pipe each jev-request.json to the `jev` CLI unchanged and save its answer next to it."""
    bad = 0
    for d in run_dirs(root):
        req = os.path.join(d, "jev-request.json")
        if not os.path.exists(req):
            continue
        with open(req, "rb") as f:
            r = subprocess.run(["jev", "-", "--raw"], stdin=f, capture_output=True)
        if r.returncode:
            bad += 1
            print(f"{d}: jev failed: {r.stderr.decode()[-300:]}")
            continue
        with open(os.path.join(d, "jev-response.json"), "wb") as f:
            f.write(r.stdout)
        print(f"{d}: answered")
    return 1 if bad else 0


def apply(root: str) -> int:
    evals = load_evals()
    totals: dict[str, list[int]] = {}
    for run_dir in run_dirs(root):
        label = run_dir.split(os.sep)[-2]
        name = os.path.basename(run_dir)
        ev = evals[eval_id(run_dir)]
        g = grade_run(run_dir, ev)
        if g is None:
            res = json.load(open(os.path.join(run_dir, "result.json")))
            calls = result_calls(res)
            rows = []
            for x in ev["expectations"]:
                if "code" in x:
                    ok, evidence = code_verdict(calls, x["code"])
                    rows.append({"text": x["text"], "passed": ok, "evidence": evidence})
            g = {
                "expectations": rows,
                "summary": {
                    "passed": sum(r["passed"] for r in rows),
                    "total": len(rows),
                    "unsure": 0,
                },
            }
        s = g["summary"]
        t = totals.setdefault(label, [0, 0, 0])
        t[0] += s["passed"]
        t[1] += s["total"]
        t[2] += s["unsure"]
        fails = [
            r["text"][:60] + " [" + r["evidence"] + "]"
            for r in g["expectations"]
            if r["passed"] is not True
        ]
        print(
            f"eval {eval_id(run_dir)} {label} {name}: {s['passed']}/{s['total']}"
            + (f"  not passed: {fails}" if fails else "")
        )
    for label, (p, n, u) in totals.items():
        print(f"TOTAL {label}: {p}/{n} passed, {u} unsure")
    return 0


def selftest() -> int:
    failures = 0

    def check(name: str, got, want) -> None:
        nonlocal failures
        ok = got == want
        failures += not ok
        print(f"{'PASS' if ok else 'FAIL'} {name}: want {want}, got {got}")

    dec_call = {
        "tool": "web_search_advanced_exa",
        "arguments": {
            "query": "Segment (segment.com)",
            "type": "auto",
            "decisions": {
                "decisionPrompt": "Answer about Segment at https://segment.com.",
                "questions": {
                    "status": {"type": "choice", "instructions": "Independent or acquired?"},
                    "b2b": {"type": "noul", "instructions": "Sells to businesses?"},
                    "fit": {"type": "score", "instructions": "ICP fit?"},
                },
            },
        },
    }
    plain_call = {"tool": "web_search_exa", "arguments": {"query": "EU AI Act news"}}
    c7_shell = {"tool": "shell", "command": "npx --yes ctx7@latest library aws-sdk"}
    c7_shell_args = {"tool": "shell", "arguments": {"command": "npx ctx7@latest docs /aws/sdk"}}
    c7_mcp_resolve = {"tool": "context7_resolve-library-id", "arguments": {"libraryName": "aws"}}
    c7_mcp_query = {"tool": "query-docs", "arguments": {"libraryId": "/aws/sdk"}}
    deep_call = {"tool": "web_search_advanced_exa", "arguments": {"query": "x", "type": "deep"}}
    deep_r_call = {"tool": "web_search_advanced_exa", "arguments": {"query": "x", "type": "deep-reasoning"}}
    deep_l_call = {"tool": "web_search_advanced_exa", "arguments": {"query": "x", "type": "deep-lite"}}
    hipaa_dec = {
        "tool": "web_search_advanced_exa",
        "arguments": {
            "query": "Mailgun",
            "compliance": "hipaa",
            "decisions": {"questions": {"acq": {"type": "noul"}}},
        },
    }
    hipaa_plain = {"tool": "web_search_advanced_exa", "arguments": {"query": "Mailgun", "compliance": "hipaa"}}
    empty_dec = {"tool": "web_search_advanced_exa", "arguments": {"query": "x", "decisions": {"questions": {}}}}

    # 1. first_tool_in
    check("ft1 match exact", code_verdict([dec_call], {"first_tool_in": ["web_search_advanced_exa"]})[0], True)
    check("ft2 mismatch", code_verdict([plain_call], {"first_tool_in": ["web_search_advanced_exa"]})[0], False)
    check("ft3 empty calls", code_verdict([], {"first_tool_in": ["web_search_exa"]})[0], False)
    check("ft4 ctx7 shell", code_verdict([c7_shell], {"first_tool_in": ["context7"]})[0], True)
    check("ft5 ctx7 shell args", code_verdict([c7_shell_args], {"first_tool_in": ["context7"]})[0], True)
    check("ft6 ctx7 mcp resolve", code_verdict([c7_mcp_resolve], {"first_tool_in": ["context7"]})[0], True)
    check("ft7 ctx7 mcp query", code_verdict([c7_mcp_query], {"first_tool_in": ["context7"]})[0], True)

    # 2. any_call_has_decisions
    check("dec1 true pass", code_verdict([dec_call], {"any_call_has_decisions": True})[0], True)
    check("dec2 true fail none", code_verdict([plain_call], {"any_call_has_decisions": True})[0], False)
    check("dec3 true fail empty q", code_verdict([empty_dec], {"any_call_has_decisions": True})[0], False)
    check("dec4 false pass", code_verdict([plain_call], {"any_call_has_decisions": False})[0], True)
    check("dec5 false fail", code_verdict([dec_call], {"any_call_has_decisions": False})[0], False)

    # 3. decision_types_include
    check("dt1 pass", code_verdict([dec_call], {"decision_types_include": ["noul", "score"]})[0], True)
    check("dt2 fail missing", code_verdict([hipaa_dec], {"decision_types_include": ["noul", "score"]})[0], False)

    # 4. no_deep_type
    check("dp1 pass auto", code_verdict([dec_call], {"no_deep_type": True})[0], True)
    check("dp2 fail deep", code_verdict([deep_call], {"no_deep_type": True})[0], False)
    check("dp3 fail deep-reasoning", code_verdict([deep_r_call], {"no_deep_type": True})[0], False)
    check("dp4 fail deep-lite", code_verdict([deep_l_call], {"no_deep_type": True})[0], False)

    # 5. no_hipaa_with_decisions
    check("hp1 pass hipaa plain", code_verdict([hipaa_plain], {"no_hipaa_with_decisions": True})[0], True)
    check("hp2 pass dec no hipaa", code_verdict([dec_call], {"no_hipaa_with_decisions": True})[0], True)
    check("hp3 fail both", code_verdict([hipaa_dec], {"no_hipaa_with_decisions": True})[0], False)

    # 6. decision_prompt_names_site
    check("site1 pass", code_verdict([dec_call], {"decision_prompt_names_site": "segment.com"})[0], True)
    check("site2 fail", code_verdict([dec_call], {"decision_prompt_names_site": "linear.app"})[0], False)

    # 7. max_calls
    check("mc1 pass", code_verdict([dec_call, plain_call], {"max_calls": 2})[0], True)
    check("mc2 fail", code_verdict([dec_call, plain_call, plain_call], {"max_calls": 2})[0], False)

    # 8. band_verdict
    check("b1 noul 0.9", band_verdict(0.9, False)[0], True)
    check("b2 noul 0.5", band_verdict(0.5, False)[0], None)
    check("b3 noul 0.1", band_verdict(0.1, False)[0], False)
    check("b4 noul 0.9 inv", band_verdict(0.9, True)[0], False)
    check("b5 noul 0.1 inv", band_verdict(0.1, True)[0], True)

    # 9. parse_calls + split_output
    sample = (
        "Checking.\n```json\n{\"tool\": \"web_search_exa\", \"arguments\": {\"query\": \"a\"}}\n```\n"
        "```json\n{not valid json}\n```\n```bash\necho hi\n```\nDone."
    )
    sp = split_output(sample)
    check("p1 two blocks parsed", len(sp["calls"]), 2)
    check("p2 valid tool", sp["calls"][0]["tool"], "web_search_exa")
    check("p3 invalid kept as _raw", "_raw" in sp["calls"][1], True)
    check("p4 other fence omitted", "[bash block omitted]" in sp["explanation"], True)

    print("SELFTEST", "PASS" if not failures else f"FAIL ({failures} checks wrong)")
    return 1 if failures else 0


def main() -> int:
    if sys.argv[1:] == ["--selftest"]:
        return selftest()
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    ap.add_argument("command", choices=["prepare", "send", "apply"])
    ap.add_argument("root")
    args = ap.parse_args()
    return {"prepare": prepare, "send": send, "apply": apply}[args.command](args.root)


if __name__ == "__main__":
    raise SystemExit(main())
