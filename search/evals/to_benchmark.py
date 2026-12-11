#!/usr/bin/env python3
"""Convert search routing eval runs into skill-creator's benchmark directory layout.

    python3 -I to_benchmark.py <iteration-dir> --out <benchmark-dir>

Reads each eval-<id>-<name>/<label>/run-<r>/{result,grading}.json (read-only) and writes:
- <out>/eval-<id>-<name>/eval_metadata.json
- <out>/eval-<id>-<name>/<label>/run-<r>/eval_metadata.json
- <out>/eval-<id>-<name>/<label>/run-<r>/grading.json
- <out>/eval-<id>-<name>/<label>/run-<r>/timing.json
- <out>/eval-<id>-<name>/<label>/run-<r>/outputs/output.md
"""
from __future__ import annotations

import argparse
import json
import re
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
EVAL_DIR_RE = re.compile(r"^eval-(\d+)-")


def load_routing_evals(routing_path: Path) -> dict[int, dict]:
    data = json.loads(routing_path.read_text(encoding="utf-8"))
    return {int(ev["id"]): ev for ev in data["evals"]}


def convert_grading(src_grading: dict) -> dict:
    expectations = []
    for exp in src_grading.get("expectations", []):
        passed = exp.get("passed")
        evidence = str(exp.get("evidence", ""))
        if passed is None:
            passed = False
            if not evidence.startswith("unsure"):
                evidence = f"unsure {evidence}".strip()
        expectations.append(
            {
                "text": exp["text"],
                "passed": bool(passed),
                "evidence": evidence,
            }
        )

    passed_count = sum(1 for e in expectations if e["passed"])
    total_count = len(expectations)
    failed_count = total_count - passed_count
    pass_rate = round(passed_count / total_count, 4) if total_count else 0.0

    return {
        "expectations": expectations,
        "summary": {
            "passed": passed_count,
            "failed": failed_count,
            "total": total_count,
            "pass_rate": pass_rate,
        },
    }


def build_timing(src_result: dict) -> dict:
    timing: dict[str, int | float] = {}
    duration_ms = src_result.get("duration_ms")
    if duration_ms is not None:
        timing["duration_ms"] = duration_ms
        timing["total_duration_seconds"] = round(duration_ms / 1000.0, 3)
    total_tokens = src_result.get("total_tokens")
    if total_tokens is not None:
        timing["total_tokens"] = total_tokens
    return timing


def write_json(path: Path, payload: dict) -> None:
    path.parent.mkdir(parents=True, exist_ok=True)
    path.write_text(json.dumps(payload, indent=2) + "\n", encoding="utf-8")


def convert_iteration(iteration_dir: Path, out_dir: Path, routing_path: Path) -> int:
    evals_by_id = load_routing_evals(routing_path)
    run_count = 0

    for eval_dir in sorted(iteration_dir.glob("eval-*")):
        if not eval_dir.is_dir():
            continue
        match = EVAL_DIR_RE.match(eval_dir.name)
        if not match:
            continue
        eid = int(match.group(1))
        if eid not in evals_by_id:
            raise KeyError(f"eval_id {eid} from {eval_dir.name} not found in {routing_path}")

        ev = evals_by_id[eid]
        metadata = {
            "eval_id": ev["id"],
            "eval_name": ev["name"],
            "prompt": ev["prompt"],
            "assertions": [e["text"] for e in ev.get("expectations", [])],
        }
        out_eval_dir = out_dir / eval_dir.name
        write_json(out_eval_dir / "eval_metadata.json", metadata)

        for label_dir in sorted(eval_dir.iterdir()):
            if not label_dir.is_dir():
                continue
            for run_dir in sorted(label_dir.glob("run-*")):
                if not run_dir.is_dir():
                    continue
                result_path = run_dir / "result.json"
                grading_path = run_dir / "grading.json"
                if not result_path.is_file() or not grading_path.is_file():
                    continue

                src_result = json.loads(result_path.read_text(encoding="utf-8"))
                src_grading = json.loads(grading_path.read_text(encoding="utf-8"))

                out_run_dir = out_eval_dir / label_dir.name / run_dir.name
                write_json(out_run_dir / "eval_metadata.json", metadata)
                write_json(out_run_dir / "grading.json", convert_grading(src_grading))
                write_json(out_run_dir / "timing.json", build_timing(src_result))

                outputs_dir = out_run_dir / "outputs"
                outputs_dir.mkdir(parents=True, exist_ok=True)
                (outputs_dir / "output.md").write_text(
                    src_result.get("output", ""), encoding="utf-8"
                )
                run_count += 1

    return run_count


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Convert search routing eval runs into skill-creator benchmark format"
    )
    parser.add_argument("iteration_dir", type=Path, help="Source iteration directory (read-only)")
    parser.add_argument("--out", required=True, type=Path, help="Destination benchmark directory")
    parser.add_argument(
        "--routing",
        type=Path,
        default=HERE / "routing.json",
        help="Path to routing.json (default: sibling routing.json)",
    )
    args = parser.parse_args()

    iteration_dir = args.iteration_dir.expanduser().resolve()
    out_dir = args.out.expanduser().resolve()
    routing_path = args.routing.expanduser().resolve()

    if not iteration_dir.is_dir():
        print(f"Error: iteration directory not found: {iteration_dir}", file=sys.stderr)
        return 1
    if not routing_path.is_file():
        print(f"Error: routing.json not found: {routing_path}", file=sys.stderr)
        return 1

    count = convert_iteration(iteration_dir, out_dir, routing_path)
    if count == 0:
        print(f"Error: no runs converted from {iteration_dir}", file=sys.stderr)
        return 1
    print(f"Converted {count} runs from {iteration_dir} -> {out_dir}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
