"""Joint byte-parser corpus plus sink behavior."""

from __future__ import annotations

import json
from pathlib import Path

import pytest

from xaiop import XaiopByteError, XaiopByteParser, XaiopSink, parse_sync
from xaiop.fragment import XaiopFragment

CORPUS = json.loads(
    (
        Path(__file__).resolve().parents[2] / "conformance" / "byte-parse" / "cases.json"
    ).read_text(encoding="utf-8")
)


def canon(value):
    if value is None:
        return "null"
    if isinstance(value, XaiopFragment):
        return canon({"$fragment": value.entries})
    if isinstance(value, bool):
        return "true" if value else "false"
    if isinstance(value, str):
        return json.dumps(value, ensure_ascii=False)
    if isinstance(value, int):
        return str(value)
    if isinstance(value, float):
        if value.is_integer():
            return str(int(value))
        return json.dumps(value)
    if isinstance(value, list):
        return "[" + ",".join(canon(v) for v in value) + "]"
    if isinstance(value, dict):
        keys = sorted(value)
        return "{" + ",".join(json.dumps(k, ensure_ascii=False) + ":" + canon(value[k]) for k in keys) + "}"
    raise TypeError(type(value))


def options(entry, mode):
    return {
        "mode": mode,
        "symbol_keys": entry.get("symbolKeys") is True,
        "demux_control": entry.get("demuxControl") is True,
        "recover": entry.get("recover") or "off",
        "retain_events": True,
    }


def wire_of(entry) -> str:
    hex_text = "".join(h for step in entry["steps"] for h in step["chunksHex"])
    return bytes.fromhex(hex_text).decode("utf-8")


def project(events):
    structural = []
    texts = []
    for ev in events:
        if ev["type"] == "error":
            continue
        if ev["type"] == "content-text":
            key = canon([ev["key"], ev["paths"]])
            if texts and texts[-1]["key"] == key:
                texts[-1]["text"] += ev["text"]
            else:
                texts.append({"key": key, "text": ev["text"]})
        else:
            structural.append(ev)
    return structural, texts


def test_byte_corpus():
    assert CORPUS["version"] == 1
    assert len(CORPUS["cases"]) >= 90
    for entry in CORPUS["cases"]:
        for mode in entry["modes"]:
            parser = XaiopByteParser(**options(entry, mode))
            for step in entry["steps"]:
                start = len(parser.events)
                error = None
                try:
                    for hex_text in step["chunksHex"]:
                        parser.push(bytes.fromhex(hex_text))
                    if step["finish"]:
                        parser.finish()
                except XaiopByteError as err:
                    error = err
                got = parser.events[start:]
                assert canon(got) == canon(step["events"]), entry["name"] + " " + mode
                if step.get("error"):
                    assert error is not None, entry["name"]
                    assert error.code == step["error"]["code"], entry["name"]
                    assert error.line == step["error"]["line"], entry["name"]
                else:
                    assert error is None, entry["name"]
            if "tree" in entry and mode == "addressable":
                assert canon(parser.value()) == canon(entry["tree"]), entry["name"]
        if entry.get("recover") in (None, "off"):
            for step in entry["steps"]:
                assert all(ev["type"] not in ("recover", "content-cancel") for ev in step["events"])
        if entry["name"] == "guess-legal-untouched":
            for step in entry["steps"]:
                assert all(ev["type"] != "recover" for ev in step["events"])
        if entry["name"] == "structure-drop-escape":
            assert any(ev["type"] == "content-cancel" for ev in entry["steps"][0]["events"])
        if entry.get("compareParseSync") and "addressable" in entry["modes"]:
            kwargs = {"symbolKeys": True} if entry.get("symbolKeys") else False
            parsed = parse_sync(wire_of(entry), kwargs)
            assert canon(parsed) == canon(entry["tree"]), entry["name"] + " parse_sync"
        if entry.get("expectParseSyncError"):
            kwargs = {"symbolKeys": True} if entry.get("symbolKeys") else False
            with pytest.raises(Exception):
                parse_sync(wire_of(entry), kwargs)
        if entry.get("splitStable"):
            raw = bytes.fromhex("".join(h for step in entry["steps"] for h in step["chunksHex"]))
            finish = entry["steps"][-1]["finish"] is True
            for mode in entry["modes"]:
                whole = XaiopByteParser(**options(entry, mode))
                split = XaiopByteParser(**options(entry, mode))
                for step in entry["steps"]:
                    for hex_text in step["chunksHex"]:
                        whole.push(bytes.fromhex(hex_text))
                if finish:
                    whole.finish()
                for i in range(len(raw)):
                    split.push(raw[i : i + 1])
                if finish:
                    split.finish()
                ws, wt = project(whole.events)
                ss, st = project(split.events)
                assert canon(ws) == canon(ss), entry["name"] + " " + mode + " split"
                assert canon(wt) == canon(st), entry["name"] + " " + mode + " text"
                if mode == "addressable":
                    assert canon(whole.value()) == canon(split.value()), entry["name"]


def test_sink_append_replace_clone():
    texts = []
    commits = []
    clones = []
    saw = {"text": False}
    sink = XaiopSink(mode="addressable")
    sink.on(["article", "body", "text"], "append", on_text=lambda text, _ev: texts.append(text))
    sink.on(
        ["n"],
        "replace",
        on_text=lambda *_a: saw.__setitem__("text", True),
        on_commit=lambda value, _ev: commits.append(value),
    )
    sink.on(["n"], "clone", on_commit=lambda value, _ev: clones.append(value))
    sink.push(">\n>article\n>body\ntext:hel")
    sink.push("lo\n<\n<\nn:1")
    sink.push("2\n")
    sink.finish()
    assert texts == ["hel", "lo"]
    assert saw["text"] is False
    assert commits == [12]
    assert clones == [12]
    assert sink.value() == {"article": {"body": {"text": "hello"}}, "n": 12}


def test_sink_paths_are_exact_and_walk_has_no_tree():
    texts = []
    nested = []
    sink = XaiopSink(mode="addressable")
    sink.on(["obj"], "append", on_text=lambda text, _ev: texts.append(text))
    sink.on(["obj", "k"], "append", on_text=lambda text, _ev: nested.append(text))
    sink.push(">\n>obj\nk:hello\n")
    sink.finish()
    assert texts == []
    assert nested == ["hello"]
    parser = XaiopByteParser(mode="walk")
    parser.push("k:1\n")
    parser.finish()
    with pytest.raises(XaiopByteError) as no_tree:
        parser.value()
    assert no_tree.value.code == "no-tree"
    with pytest.raises(XaiopByteError) as closed:
        parser.push("a")
    assert closed.value.code == "closed"


def test_sink_cancel_recover_and_on_event():
    k = []
    other = []
    types = []
    flags = {"text": False, "cancel": False}
    dropped = XaiopSink(mode="addressable", recover="structure")
    dropped.on_event(lambda ev: types.append(ev["type"]))
    dropped.on(
        ["k"],
        "append",
        on_text=lambda text, _ev: k.append("text:" + text),
        on_cancel=lambda _ev: k.append("cancel"),
        on_recover=lambda ev: k.append("recover:" + ev["action"]),
    )
    dropped.on(
        ["m"],
        "append",
        on_text=lambda text, _ev: other.append(text),
        on_cancel=lambda _ev: other.append("cancel"),
        on_recover=lambda _ev: other.append("recover"),
    )
    dropped.on(
        ["k"],
        "replace",
        on_text=lambda *_a: flags.__setitem__("text", True),
        on_cancel=lambda _ev: flags.__setitem__("cancel", True),
    )
    dropped.push(">\nk:ab\\q\nm:2\n")
    dropped.finish()
    assert k == ["text:abq", "cancel", "recover:drop"]
    assert other == ["2"]
    assert flags == {"text": False, "cancel": True}
    assert "structure" in types and "content-cancel" in types and "recover" in types

    rewritten = []
    guessed = XaiopSink(mode="addressable", recover="guess")
    guessed.on(
        ["k"],
        "append",
        on_text=lambda text, _ev: rewritten.append("text:" + text),
        on_cancel=lambda _ev: rewritten.append("cancel"),
        on_recover=lambda ev: rewritten.append("recover:" + ev["action"]),
    )
    guessed.push("k:ab\\q\n")
    guessed.finish()
    assert rewritten == ["text:abq", "cancel", "recover:rewrite", "text:abq"]


def test_acceptance_locks_recovery_trees_and_sink_edges():
    samples = [
        ("structure", ">\nk:ab\\q\nm:2\n", {"m": 2}),
        ("structure", ">\n>article\n>bo dy\n>x\nk:1\n<\n<\ntitle:ok\n", {"article": {"title": "ok"}}),
        ("structure", ">\n>article\n>bo dy\nk:1\n.\ntitle:ok\n", {"article": {}, "title": "ok"}),
        ("structure", "=nope\nk:1\n", {"$fragment": {"k": 1}}),
        ("structure", "text:ab\\", {}),
        ("guess", ">>item\nk:1\n", {"$fragment": {"item": {"k": 1}}}),
        ("guess", ">\n:12\n", {"_": [12]}),
        ("guess", "=meta\nname:a\n", {"$fragment": {"meta": {"name": "a"}}}),
        ("guess", "k:ab\\q\n", {"$fragment": {"k": "abq"}}),
        ("guess", ">\nk:1\n", {"k": 1}),
        ("guess", ">\n>box-\n>item\nk:1\n", {"box": [], "item": {"k": 1}}),
        ("guess", "a:1\n>\nb:2\n", {"$fragment": {"a": 1, "b": 2}}),
        ("guess", ">\n&\nk:1\n", {"k": 1}),
        ("guess", "-\n?2\n", [{}, {}, {}]),
    ]
    for recover, wire, tree in samples:
        parser = XaiopByteParser(mode="addressable", recover=recover)
        parser.push(wire)
        parser.finish()
        assert canon(parser.value()) == canon(tree), wire

    strict = XaiopByteParser(mode="addressable")
    with pytest.raises(XaiopByteError) as err:
        strict.push("k:ab\\q\n")
    assert err.value.code == "syntax"

    walk = XaiopByteParser(mode="walk", recover="guess")
    walk.push("k:1\n")
    walk.finish()
    with pytest.raises(XaiopByteError) as no_tree:
        walk.value()
    assert no_tree.value.code == "no-tree"

    wire = ">\nk:ab\\q\nm:2\n"
    direct = XaiopByteParser(mode="addressable", recover="structure", retain_events=True)
    direct.push(wire)
    direct.finish()
    seen = []
    sink = XaiopSink(mode="addressable", recover="structure")
    sink.on_event(lambda ev: seen.append(ev["type"]))

    def boom(*_a):
        raise AssertionError("prefix path must stay quiet")

    sink.on(["k", "x"], "append", on_cancel=boom, on_recover=boom)
    sink.push(wire)
    sink.finish()
    assert seen == [ev["type"] for ev in direct.events]

    recovered = {"hit": False}
    skip = XaiopSink(mode="addressable", recover="structure")
    skip.on(["article"], "append", on_recover=lambda _ev: recovered.__setitem__("hit", True))
    skip.push(">\n>article\n>bo dy\nk:1\n<\ntitle:ok\n")
    skip.finish()
    assert recovered["hit"] is False
    assert canon(skip.value()) == canon({"article": {"title": "ok"}})


def test_failed_parser_stays_closed():
    parser = XaiopByteParser(mode="walk")
    with pytest.raises(XaiopByteError) as first:
        parser.push("=")
    assert first.value.code == "address-operator"
    with pytest.raises(XaiopByteError) as second:
        parser.push("a")
    assert second.value.code == "closed"
