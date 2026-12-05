import time

from xaiop import (
    DROP,
    XaiopByteParser,
    XaiopSink,
    XaiopStream,
    chunks_of,
    decide_guess,
    decide_structure,
    parse_sync,
)


def test_text_hook_rewrites_value() -> None:
    parser = XaiopByteParser(mode="addressable", retain_events=True)
    parser.on_decide(lambda ctx: "HEL" if ctx["when"] == "text" and ctx["text"] == "hel" else None)
    parser.push(">\nk:hel")
    parser.push("lo\n.\n")
    parser.finish()
    texts = [ev["text"] for ev in parser.events if ev["type"] == "content-text"]
    assert texts == ["HEL", "lo"]
    assert parser.value() == {"k": "HELlo"}


def test_line_hook_drops_and_rewrites() -> None:
    parser = XaiopByteParser(mode="addressable")

    def decide(ctx):
        if ctx["when"] != "line":
            return None
        if ctx["raw"].startswith("b:"):
            return DROP
        if ctx["view"].key == "a":
            return "a:7"
        return None

    parser.on_decide(decide)
    parser.push(">\na:1\nb:2\nc:3\n.\n")
    parser.finish()
    assert parser.value() == {"a": 7, "c": 3}


def test_error_hook_null_keeps_parser_open() -> None:
    parser = XaiopByteParser(mode="addressable")
    parser.on_decide(lambda ctx: DROP if ctx["when"] == "error" else None)
    parser.push(">\nk:ab\\q\nk:2\n.\n")
    parser.finish()
    assert parser.failed is False
    assert parser.value() == {"k": 2}


def test_decide_guess_matches_recover() -> None:
    wire = ">\nk:ab\\q\n.\n"
    preset = XaiopByteParser(mode="addressable", recover="guess")
    preset.push(wire)
    preset.finish()
    hooked = XaiopByteParser(mode="addressable")
    hooked.on_decide(lambda ctx: decide_guess(ctx) if ctx["when"] == "error" else None)
    hooked.push(wire)
    hooked.finish()
    assert hooked.value() == preset.value()


def test_decide_structure_matches_recover() -> None:
    wire = ">\n>bad\nk:1\n<\nk:2\n.\n"
    preset = XaiopByteParser(mode="addressable", recover="structure")
    preset.push(wire)
    preset.finish()
    hooked = XaiopByteParser(mode="addressable")
    hooked.on_decide(lambda ctx: decide_structure(ctx) if ctx["when"] == "error" else None)
    hooked.push(wire)
    hooked.finish()
    assert hooked.value() == preset.value()


def test_sink_forwards_on_decide() -> None:
    sink = XaiopSink(mode="addressable")
    sink.on_decide(lambda ctx: DROP if ctx["when"] == "line" and ctx["raw"] == "b:1" else None)
    sink.push(">\na:1\nb:1\n.\n")
    sink.finish()
    assert sink.value() == {"a": 1}


def test_chain_sees_rewrite_and_drop_stops_it() -> None:
    seen: list[str] = []
    parser = XaiopByteParser(mode="addressable")

    def first(ctx):
        if ctx["when"] != "text":
            return None
        seen.append(ctx["text"])
        return "AB" if ctx["text"] == "ab" else None

    def second(ctx):
        if ctx["when"] != "text":
            return None
        seen.append("second:" + ctx["text"])
        return DROP if ctx["text"] == "AB" else None

    parser.on_decide(first)
    parser.on_decide(second)
    parser.push(">\nk:ab\n.\n")
    parser.finish()
    assert seen == ["ab", "second:AB"]
    assert parser.value() == {"k": ""}


def test_clear_decide_restores_failure() -> None:
    parser = XaiopByteParser(mode="addressable")
    parser.on_decide(lambda _ctx: DROP)
    parser.clear_decide()
    try:
        parser.push("k:ab\\q\n")
    except Exception as err:
        assert "unknown Content escape" in str(err)
    else:
        raise AssertionError("expected a hard failure")
    assert parser.failed is True


def test_bad_return_and_preset_on_text_are_rejected() -> None:
    parser = XaiopByteParser()
    parser.on_decide(lambda _ctx: 1)
    try:
        parser.push(">\nk:a\n")
    except TypeError as err:
        assert "string" in str(err)
    else:
        raise AssertionError("expected TypeError")


def test_text_rewrite_types_numbers_and_newlines() -> None:
    numbers = XaiopByteParser(mode="addressable")
    numbers.on_decide(lambda ctx: "42" if ctx["when"] == "text" and ctx["text"] == "1" else None)
    numbers.push(">\nk:1\n.\n")
    numbers.finish()
    assert numbers.value() == {"k": 42}

    lines = XaiopByteParser(mode="addressable")
    lines.on_decide(lambda ctx: "b\nc" if ctx["when"] == "text" and ctx["text"] == "a" else None)
    lines.push(">\nk:a\n.\n")
    lines.finish()
    assert lines.value() == {"k": "b\nc"}


def test_drop_only_fragment_commits_empty_string() -> None:
    parser = XaiopByteParser(mode="addressable")
    parser.on_decide(lambda ctx: DROP if ctx["when"] == "text" else None)
    parser.push(">\nk:zz\n.\n")
    parser.finish()
    assert parser.value() == {"k": ""}


def test_line_drop_cancels_opened_content() -> None:
    parser = XaiopByteParser(mode="addressable", retain_events=True)
    parser.on_decide(lambda ctx: DROP if ctx["when"] == "line" and ctx["raw"] == "k:1" else None)
    parser.push(">\nk:1\n.\n")
    parser.finish()
    types = [ev["type"] for ev in parser.events]
    assert "content-open" in types
    assert "content-cancel" in types
    assert "content-commit" not in types
    assert parser.value() == {}


def test_split_bad_escape_keeps_the_next_line() -> None:
    parser = XaiopByteParser(mode="addressable")
    parser.on_decide(lambda ctx: DROP if ctx["when"] == "error" else None)
    parser.push(">\nk:ab\\q")
    parser.push("XX\nk:3\n.\n")
    parser.finish()
    assert parser.value() == {"k": 3}


def test_illegal_replacement_closes_the_parser() -> None:
    parser = XaiopByteParser(mode="addressable")
    parser.on_decide(lambda ctx: "" if ctx["when"] == "error" else None)
    try:
        parser.push(">\nk:ab\\q\n.\n")
    except Exception:
        pass
    else:
        raise AssertionError("expected failure")
    assert parser.failed is True


def test_none_on_error_falls_through_to_guess() -> None:
    wire = ">\nk:ab\\q\n.\n"
    preset = XaiopByteParser(mode="addressable", recover="guess")
    preset.push(wire)
    preset.finish()
    hooked = XaiopByteParser(mode="addressable", recover="guess")
    hooked.on_decide(lambda _ctx: None)
    hooked.push(wire)
    hooked.finish()
    assert hooked.value() == preset.value()


def test_crlf_and_retain_wire() -> None:
    parser = XaiopByteParser(mode="addressable")
    parser.retain_wire()
    parser.on_decide(lambda ctx: "k:AB" if ctx["when"] == "line" and ctx["raw"] == "k:ab" else None)
    parser.push(">\r\nk:ab\r\n.\r\n")
    parser.finish()
    assert parser.value() == {"k": "AB"}
    assert parser.take_wire() == ">\nk:AB\n.\n"
    assert parser.take_wire() == ""


def test_finish_decides_a_trailing_line() -> None:
    parser = XaiopByteParser(mode="addressable")
    parser.on_decide(lambda ctx: "k:8" if ctx["when"] == "line" and ctx["raw"] == "k:1" else None)
    parser.push(">\nk:1")
    parser.finish()
    assert parser.value() == {"k": 8}


def test_stream_text_rewrite_sees_split_chunks() -> None:
    stream = XaiopStream(
        "raw://decide",
        merge_chunk_window=False,
        decide=lambda ctx: "HEL" if ctx["when"] == "text" and ctx["text"] == "hel" else None,
    )
    done: list = []
    stream.on_chunk(lambda *_a, **_k: None)
    stream.on_done(done.append)
    stream.send_raw(chunks_of(">\nk:hel", "lo\n.\n"))
    deadline = time.time() + 3
    while stream.status != "completed" and time.time() < deadline:
        time.sleep(0.01)
    assert done[0] == {"k": "HELlo"}


def test_stream_without_decide_matches_parse() -> None:
    wire = ">\na:1\nb:2\n.\n"
    stream = XaiopStream("raw://plain", merge_chunk_window=False)
    done: list = []
    stream.on_chunk(lambda *_a, **_k: None)
    stream.on_done(done.append)
    stream.send_raw(chunks_of(wire))
    deadline = time.time() + 3
    while stream.status != "completed" and time.time() < deadline:
        time.sleep(0.01)
    assert done[0] == parse_sync(wire)


def test_event_log_drops_unless_retained() -> None:
    parser = XaiopByteParser(mode="addressable")
    batch = parser.push(">\nk:1\n")
    assert parser.events == []
    assert any(ev["type"] == "content-commit" for ev in batch)
    parser.retain_events_log()
    parser.push("m:2\n")
    parser.finish()
    assert any(ev["type"] == "content-commit" for ev in parser.events)
    assert parser.value() == {"k": 1, "m": 2}


def test_watched_path_skips_sibling_subtree() -> None:
    sink = XaiopSink(mode="addressable")
    texts: list[str] = []
    sink.on(["keep", "v"], "append", on_text=lambda text, _ev=None: texts.append(text))
    batch = sink.push(">\n>keep\nv:1\n>skip\nv:9\n<\nv:2\n")
    sink.finish()
    assert texts == ["1", "2"]
    assert not any(ev.get("text") == "9" for ev in batch)
    assert sink.value() == {"keep": {"v": 2}}


def test_escaped_scan_stays_linear() -> None:
    def once(n: int) -> float:
        parser = XaiopByteParser(mode="walk")
        body = "\\" * n
        t0 = time.perf_counter()
        parser.push(f"k:{body}\n")
        parser.finish()
        return time.perf_counter() - t0

    once(4000)
    small = once(64000)
    large = once(256000)
    assert large < small * 6, f"256k {large:.3f}s vs 64k {small:.3f}s"
    assert large < 1.0
