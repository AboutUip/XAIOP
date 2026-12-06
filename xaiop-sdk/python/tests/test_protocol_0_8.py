"""Protocol 0.8 conformance. Bytes come from the shared cases file."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from xaiop import (
    LINE_KIND,
    LiveParser,
    XaiopEncodeError,
    XaiopSyntaxError,
    classify_line,
    compile_changes,
    compile_ops,
    compile_statement,
    encode_absolute,
    materialize,
    parse_sync,
)

CASES = json.loads(
    (
        Path(__file__).resolve().parents[2] / "conformance" / "protocol-0.8" / "cases.json"
    ).read_text(encoding="utf-8")
)["cases"]


def _num_eq(a, b) -> bool:
    if isinstance(a, bool) or isinstance(b, bool):
        return isinstance(a, bool) and isinstance(b, bool) and a is b
    if isinstance(a, (int, float)) and isinstance(b, (int, float)):
        return float(a) == float(b)
    return a == b


def _deep_eq(a, b) -> bool:
    if isinstance(a, dict) and isinstance(b, dict):
        if set(a) != set(b):
            return False
        return all(_deep_eq(a[k], b[k]) for k in a)
    if isinstance(a, list) and isinstance(b, list):
        return len(a) == len(b) and all(_deep_eq(x, y) for x, y in zip(a, b))
    return _num_eq(a, b)


def _cursor_eq(actual, expect) -> bool:
    if len(actual) != len(expect):
        return False
    for info, want in zip(actual, expect):
        if info["kind"] != want["kind"] or info["length"] != want["length"]:
            return False
        if not _deep_eq(info["path"], want["path"]):
            return False
    return True


def _as_list(value):
    return value if isinstance(value, list) else [value]


@pytest.mark.parametrize("case", CASES, ids=lambda c: c["id"])
def test_protocol_0_8_case(case: dict) -> None:
    opts = {"symbolKeys": case.get("symbolKeys") is True}
    if case["kind"] == "generate":
        if "absolute" in case:
            wire = encode_absolute(case["absolute"], opts)
            assert wire == case["expectWire"]
            parsed = materialize(parse_sync(wire, opts))
            assert _deep_eq(parsed, case["expect"]), case["id"]
            return

        def run_named():
            return compile_ops(_as_list(case["named"]), opts)

        def run_statement():
            return compile_statement(case["statement"], opts)

        def run_event():
            return compile_changes(_as_list(case["event"]), opts)

        if case.get("error"):
            with pytest.raises(XaiopEncodeError):
                run_named()
            with pytest.raises(XaiopEncodeError):
                run_statement()
            with pytest.raises(XaiopEncodeError):
                run_event()
            return
        wires = [run_named(), run_statement()]
        if "event" in case:
            wires.append(run_event())
        for wire in wires:
            assert wire == case["expectWire"], case["id"]
        parsed = materialize(parse_sync(f"{case.get('prefix') or ''}{case['expectWire']}", opts))
        assert _deep_eq(parsed, case["expect"]), case["id"]
        return

    if case["kind"] == "parse_error":
        with pytest.raises(XaiopSyntaxError):
            parse_sync(case["wire"], opts)
        return

    if case["kind"] == "rollback":
        live = LiveParser(opts)
        if case.get("prefix"):
            live.feed_text(case["prefix"])
        before = materialize(live.value())
        cursors = live.cursor_infos()
        with pytest.raises(XaiopSyntaxError):
            live.feed_line(case["line"])
        assert _deep_eq(materialize(live.value()), case["expect"]), case["id"]
        assert _deep_eq(before, case["expect"]), case["id"]
        if case.get("cursor"):
            assert _cursor_eq(live.cursor_infos(), case["cursor"]), case["id"]
        else:
            assert _cursor_eq(live.cursor_infos(), cursors), case["id"]
        return

    if case["kind"] != "parse":
        raise AssertionError(f"unknown kind {case['kind']}")
    parsed = materialize(parse_sync(case["wire"], opts))
    assert _deep_eq(parsed, case["expect"]), case["id"]
    live = LiveParser(opts)
    live.feed_text(case["wire"])
    assert _deep_eq(materialize(live.value()), case["expect"]), case["id"]
    if case.get("cursor"):
        assert _cursor_eq(live.cursor_infos(), case["cursor"]), case["id"]


def test_line_kinds_keep_old_ids_and_name_new_operators() -> None:
    assert LINE_KIND["CONTENT"] == "content"
    assert LINE_KIND["SELECT"] == "select"
    assert classify_line("+2").kind == LINE_KIND["INSERT"]
    assert classify_line("~a>>b").kind == LINE_KIND["MOVE"]
    assert classify_line("^a>>b").kind == LINE_KIND["COPY"]
    assert classify_line("%a>b").kind == LINE_KIND["RENAME"]
    assert classify_line("+2:x").kind == LINE_KIND["CONTENT"]
    assert classify_line("+count:1").kind == LINE_KIND["CONTENT"]
    assert classify_line("'k:v").kind == LINE_KIND["CONTENT"]
    assert classify_line("'item value").kind == LINE_KIND["UNKNOWN"]
    assert classify_line("?'item").kind == LINE_KIND["SELECT"]


def test_rename_and_move_keep_the_same_value() -> None:
    live = LiveParser()
    live.feed_text(">\n>holder\n>child\nn:1\n<\n")
    child = live.value()["holder"]["child"]
    live.feed_line("%child>kid")
    assert live.value()["holder"]["kid"] is child
    box = LiveParser()
    box.feed_text(">\n>arr-\n>\nid:a\n<\n<\n")
    obj = box.value()["arr"][0]
    box.feed_line("~arr>?0>>dest")
    assert box.value()["dest"] is obj
    assert box.value()["arr"] == []


def test_one_index_range_is_still_broadcast() -> None:
    live = LiveParser()
    live.feed_text(">\n>rows-\n>\nn:1\n<\n?0..0\n")
    assert len(live.cursor_infos()) == 1
    with pytest.raises(XaiopSyntaxError, match="broadcast"):
        live.feed_line("+0")
