"""The rules in desk.py that stop a silent repeat or a lost promise. Expected values come from the rule."""
from __future__ import annotations

import importlib.util
import json
from datetime import date
from pathlib import Path

import pytest

SCRIPT = Path(__file__).resolve().parents[1] / "scripts" / "desk.py"
spec = importlib.util.spec_from_file_location("desk", SCRIPT)
desk = importlib.util.module_from_spec(spec)
spec.loader.exec_module(desk)

TODAY = date(2026, 12, 4)
URL = "https://example.slack.com/archives/D1/p1"


def test_cursor_never_moves_back_and_a_refusal_leaves_the_file(tmp_path: Path) -> None:
    state = tmp_path / "state.json"
    desk.set_cursor(state, "slack", "2026-12-04T15:00:00Z")
    desk.set_cursor(state, "harness_shipped", "410000")
    before = state.read_text()
    with pytest.raises(desk.DeskError, match="never moves back"):
        desk.set_cursor(state, "slack", "2026-12-04T14:00:00Z")
    with pytest.raises(desk.DeskError, match="never moves back"):
        desk.set_cursor(state, "harness_shipped", "409999")
    assert state.read_text() == before


def test_one_source_link_is_one_promise_and_closing_keeps_the_record(tmp_path: Path) -> None:
    promises = tmp_path / "promises.json"
    first = desk.add(promises, "a platform lead", "Send the BCP numbers", URL, "slack", "2026-12-05", TODAY)
    again = desk.add(promises, "a platform lead", "Send BCP numbers (reworded)", URL, "slack", None, TODAY)
    assert again["id"] == first["id"]
    assert len(json.loads(promises.read_text())) == 1
    desk.close(promises, first["id"], "replied in the same DM", False, TODAY)
    [kept] = json.loads(promises.read_text())
    assert (kept["status"], kept["evidence"]) == ("done", "replied in the same DM")


def test_a_due_promise_is_dmed_once_per_day(tmp_path: Path) -> None:
    promises = tmp_path / "promises.json"
    desk.add(promises, "the manager", "Review the ADR", URL, "teams", "2026-12-03", TODAY)
    assert len(desk.due_now(promises, TODAY, mark=True)) == 1
    assert desk.due_now(promises, TODAY, mark=True) == []
    assert len(desk.due_now(promises, date(2026, 12, 5), mark=False)) == 1
