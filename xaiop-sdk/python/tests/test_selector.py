"""Phase selection through the public API, including the shared wire fixtures."""

import json
import random
import re
import sys
import tracemalloc
from concurrent.futures import Future
from dataclasses import FrozenInstanceError
from pathlib import Path

import pytest

from xaiop import (
    TYPE,
    XaiopFragment,
    XaiopSelectionContext,
    XaiopSelector,
    XaiopSelectorError,
    XaiopSyntaxError,
    encode_sync,
    parse_sync,
)

CONFORMANCE = Path(__file__).resolve().parents[2] / "conformance"


@pytest.mark.parametrize("mode", ["all", "data"])
def test_constant_compares_numbers_as_binary64_without_coercing_delivered_values(mode):
    seen, errors = [], []
    selector = XaiopSelector(operators=mode)
    selector.subscribe(["version"], constant="verify", on_value=lambda value, ctx: seen.append(value),
                       on_error=lambda error: errors.append(error.code))
    selector.push("version:9007199254740992\n.\nversion:9007199254740993\n.\nversion:9007199254740994\n.\n")
    selector.finish()
    assert seen == [9007199254740992, 9007199254740993]
    assert errors == ["constant"]


def cases(name):
    return json.loads((CONFORMANCE / name / "cases.json").read_text(encoding="utf-8"))["cases"]


def byte_chunks(wire, size):
    data = wire.encode("utf-8")
    return (memoryview(data)[start : start + size] for start in range(0, len(data), size))


def collect(paths, chunks, **options):
    events = []
    selector = XaiopSelector(**options)

    def record(index, ctx, **event):
        events.append(dict(index=index, phase=ctx.phase, line=ctx.line, boundary=ctx.boundary, **event))

    for i, path in enumerate(paths):
        selector.subscribe(
            path,
            on_value=lambda value, ctx, i=i: record(i, ctx, value=value),
            on_missing=lambda ctx, i=i: record(i, ctx, missing=True),
        )
    for chunk in chunks:
        selector.push(chunk)
    selector.finish()
    return events


def reference(wire, paths, symbol_keys=False):
    missing = object()

    def lookup(value, path):
        for part in path:
            if isinstance(part, str) and isinstance(value, dict):
                value = value.get(part, missing)
            elif isinstance(part, int) and isinstance(value, list) and part < len(value):
                value = value[part]
            else:
                return missing
        return value

    lines = re.split(r"\r\n|\r|\n", wire)
    while lines and not lines[-1]:
        lines.pop()
    events = []
    present = set()
    phase = 0
    for i, raw in enumerate(lines):
        logical = raw.removeprefix("\ufeff") if i == 0 else raw
        if logical != "." and i != len(lines) - 1:
            continue
        phase += 1
        root = parse_sync("\n".join(lines[: i + 1]), {"symbol_keys": symbol_keys})
        if isinstance(root, XaiopFragment):
            root = root.entries
        for index, path in enumerate(paths):
            value = lookup(root, path)
            event = dict(index=index, phase=phase, line=i + 1, boundary="dot" if logical == "." else "eof")
            if value is not missing:
                present.add(index)
                events.append(dict(event, value=value))
            elif index in present:
                present.remove(index)
                events.append(dict(event, missing=True))
    return events


@pytest.mark.parametrize("case", cases("selector"), ids=lambda case: case["id"])
def test_shared_selector_corpus(case):
    paths, wire = case["paths"], case["wire"]
    symbol_keys = case.get("symbolKeys", False)
    assert reference(wire, paths, symbol_keys) == case["events"]
    for mode in case["modes"]:
        for chunks in ([wire], wire, byte_chunks(wire, 1), byte_chunks(wire, 7)):
            assert collect(paths, chunks, operators=mode, symbol_keys=symbol_keys) == case["events"]


@pytest.mark.parametrize(
    "case", [case for case in cases("protocol-0.8") if case["kind"] != "generate"],
    ids=lambda case: case["id"],
)
def test_all_mode_uses_protocol_08_execution(case):
    symbol_keys = case.get("symbolKeys", False)
    if case["kind"] != "parse":
        wire = case["wire"] if "wire" in case else case.get("prefix", "") + case["line"]
        with pytest.raises(XaiopSyntaxError):
            collect([[]], byte_chunks(wire, 3), symbol_keys=symbol_keys)
        return
    wire = case["wire"]
    parsed = parse_sync(wire, {"symbol_keys": symbol_keys})
    root = parsed.entries if isinstance(parsed, XaiopFragment) else parsed
    keys = list(root) if isinstance(root, dict) else list(range(len(root)))
    paths = [[key, *suffix] for key in keys[:5] for suffix in ([], [0], ["name"])]
    for selection in (paths, [[]]):
        assert collect(selection, byte_chunks(wire, 3), symbol_keys=symbol_keys) == reference(wire, selection, symbol_keys)


def test_seeded_sparse_projections_match_parser_with_reopens_and_replacements():
    rng = random.Random(582)

    def scalar():
        return rng.choice([None, False, True, 42, -3.25, "01", "", "é😀\\\r\n:?"])

    def obj():
        return {"name": scalar(), "nested": {"1": scalar()}, "rows": [scalar(), {"id": scalar()}]}

    for _ in range(48):
        doc = {"ignore": obj(), "profile": obj(), "rows": [scalar(), obj(), [scalar(), scalar()]]}
        first = encode_sync(doc, dot_policy="none")
        later = [".", "@profile>rows", ":append", ".", "profile:gone", ".", "@profile>rows", "id:8"]
        wire = "\ufeff" + first + rng.choice(["\r\n", "\r", "\n"]).join(later)
        paths = [["profile", "name"], ["profile", "nested", "1"], ["profile", "rows", 2],
                 ["rows", 1, "rows", 1, "id"], ["rows", 2, rng.randrange(2)], ["ignore", "name"]]
        for selection in (paths, [[], *paths]):
            assert collect(selection, byte_chunks(wire, rng.randint(1, 19)), operators="data") == reference(wire, selection)


@pytest.fixture(params=["all", "data"])
def mode(request):
    return request.param


def test_framing_fragments_and_phase_boundaries(mode):
    paths = [[], ["root"], ["\ufeffa"], [1, 0]]
    for wire in ("", "\r\n", ".\n.\r\n\r", "\ufeff.\r#note\r", "\ufeff\ufeffa:1",
                 "root:yes\r>obj\rvalue:line\\rnext", "\ufeff-\r\n:1\r\n-\r\n:true\r\n.\r"):
        assert collect(paths, byte_chunks(wire, 1), operators=mode) == reference(wire, paths)
    with pytest.raises(XaiopSyntaxError) as error:
        collect([[]], ["\ufeff"], operators=mode)
    assert error.value.line == 1
    phases = ".\n" * 4096 + "name:last\n."
    assert collect([["name"]], [phases], operators=mode) == [
        dict(index=0, phase=4097, line=4098, boundary="dot", value="last")
    ]


@pytest.mark.parametrize(("wire", "line"), [
    (">\n>ignore\na:\\q\n", 3), (">\n>ignore\na:trailing\\", 3),
    (">\n\r\nname:x\n", 2), (">\n>bad label\n", 2),
    (">\n@missing>>key\n", 2), (">\n:invalid\n", 2), (">\n<\n", 2),
    (">\n>ignore-\n>named\n", 3), (">\n>ignore\n-\n", 3),
    (">\n>rows-\n>\n>other-\n>invalid\n", 5), (">\n>bad\ufefflabel\n", 2),
])
def test_strict_outside_selected_branch(mode, wire, line):
    for chunks in ([wire], wire, byte_chunks(wire, 1)):
        with pytest.raises(XaiopSyntaxError) as error:
            collect([["only"]], chunks, operators=mode)
        assert error.value.line == line


def test_utf8_errors_and_prior_deliveries(mode):
    for invalid in (b"\xff", b"\xe4\xbd"):
        seen = []
        selector = XaiopSelector(operators=mode).subscribe(["name"], on_value=lambda value, ctx: seen.append(value))
        selector.push(bytearray(b"name:ok\n.\nignore:"))
        with pytest.raises(XaiopSelectorError) as error:
            selector.push(invalid).finish()
        assert (error.value.code, error.value.line, error.value.phase, error.value.path) == ("utf8", 3, None, None)
        assert isinstance(error.value.cause, UnicodeDecodeError)
        assert seen == ["ok"]
        with pytest.raises(XaiopSelectorError, match="closed"):
            selector.finish()

    seen.clear()
    selector = XaiopSelector(operators=mode).subscribe(["a"], on_value=lambda value, ctx: seen.append(value))
    with pytest.raises(XaiopSelectorError) as error:
        selector.push(b"a:1\n.\n\xff")
    assert (error.value.code, error.value.line, seen) == ("utf8", 1, [])


def test_internal_utf8_window_can_split_a_code_point(mode):
    # The first byte of the emoji ends the selector's 16 KiB decoding window.
    wire = "ignored:" + "x" * ((16 * 1024) - len("ignored:") - 1) + "😀\r\nname:世界\r\n.\r\n"
    assert collect([["name"]], [wire.encode("utf-8")], operators=mode) == reference(wire, [["name"]])


def test_paths_are_immutable_exact_and_handlers_get_independent_snapshots(mode):
    path = ["profile"]
    seen = []

    def map_value(value, ctx):
        assert isinstance(ctx, XaiopSelectionContext) and ctx.path == ("profile",)
        with pytest.raises(FrozenInstanceError):
            ctx.phase = 99
        value["name"] += "!"
        return value["name"]

    def save(value, _):
        seen.append(value)

    selector = XaiopSelector(operators=mode)
    selector.subscribe(path, map=map_value, on_value=save)
    selector.subscribe(("profile",), on_value=save)
    selector.subscribe(("profile", "name"), on_value=save)
    path[0] = "unrelated"
    selector.push(">\n>profile\nname:Ada\n.\n@profile\nname:Grace\n.\n").finish()
    assert seen == ["Ada!", {"name": "Ada"}, "Ada", "Grace!", {"name": "Grace"}, "Grace"]
    wire = ">\n>__proto__\nprivate:1\n.\n@__proto__\nprivate:2\n.\n"
    paths = [[], ["__proto__", "private"], ["toString"]]
    assert collect(paths, [wire], operators=mode) == reference(wire, paths)


def test_type_checks_are_non_coercing_and_run_before_map(mode):
    errors, seen = [], []
    selector = XaiopSelector(operators=mode)
    selector.subscribe(["price"], type="number", on_value=lambda v, c: seen.append(v), on_error=errors.append)
    selector.subscribe(["price"], type=(TYPE.INT, "number", "string"), map=lambda v, c: float(v),
                       on_value=lambda v, c: seen.append(v * 2))
    selector.subscribe(["rows"], type="array<object<id:int>>", on_value=lambda v, c: seen.append(v))
    selector.push(">\nprice: 42\n>rows-\nid:1.0\n.\nprice:1.25\n.\n").finish()
    assert seen == [84, [{"id": 1}], 1.25, 2.5, [{"id": 1}]]
    assert len(errors) == 1
    error = errors[0]
    assert (error.code, error.line, error.phase, error.path) == ("type", 5, 1, ("price",))
    for expected, content in [("null", "null"), ("boolean", "false"), ("string", ""),
                              ("float", "1.25"), ("int", "-0"), ("float", "9007199254740992"),
                              ("string", "1²"), ("object<absent:any>", None)]:
        wire = ">v" if content is None else f"v:{content}"
        XaiopSelector(operators=mode).subscribe(["v"], type=expected, on_value=lambda v, c: None).push(wire).finish()
    for expected, content in [("int", "true"), ("int", "9007199254740992"), ("float", "1.0"),
                              ("number", "true"), ("number", "1e10000"), ("float", "1e10000")]:
        with pytest.raises(XaiopSelectorError, match="subscription type") as error:
            XaiopSelector(operators=mode).subscribe(["v"], type=expected, on_value=lambda v, c: None).push(f"v:{content}").finish()
        assert error.value.code == "type"


def test_valid_integer_exceeding_python_decimal_limit_still_has_number_semantics(mode):
    get_limit = getattr(sys, "get_int_max_str_digits", None)
    limit = get_limit() if get_limit is not None else 0
    if not limit or limit > 100_000:
        pytest.skip("Python decimal conversion is unlimited or configured above the test range")
    wire = "v:" + "9" * (limit + 1)
    with pytest.raises(XaiopSelectorError, match="subscription type") as error:
        XaiopSelector(operators=mode).subscribe(["v"], type="number", on_value=lambda v, c: None).push(wire).finish()
    assert error.value.code == "type"


def test_constant_checks_raw_values_and_retains_baseline(mode):
    errors, seen = [], []

    def change_snapshot(value, _):
        value["version"] += 10
        return value["version"]

    selector = XaiopSelector(operators=mode)
    selector.subscribe(["meta"], constant="verify", type="object", map=change_snapshot,
                       on_value=lambda v, c: seen.append(v), on_error=errors.append)
    selector.subscribe(["meta", "version"], constant="verify", on_value=lambda v, c: None, on_error=errors.append)
    selector.push(">\n>meta\nversion:1\nname:a\n.\nmeta:gone\n.\n>meta\nname:a\nversion:1.0\n.\n"
                  "@meta\nversion:true\n.\n@meta\nversion:1").finish()
    assert seen == [11, 11, 11]
    assert [(e.code, e.phase) for e in errors] == [("type", 2), ("constant", 2), ("constant", 4), ("constant", 4)]


def test_first_retries_after_failed_delivery_and_preserves_siblings(mode):
    seen = []
    cause = ValueError("rejected")

    def map_value(v, _):
        if v == "bad":
            raise cause
        return v

    def recover(error):
        assert error.cause is cause and error.__cause__ is cause
        seen.append(error.code)

    selector = XaiopSelector(operators=mode)
    selector.subscribe(["name"], take="first", map=map_value, on_value=lambda v, c: seen.append("first:" + v), on_error=recover)
    selector.subscribe(["name"], on_value=lambda v, c: seen.append(v))
    selector.push(".\nname:bad\n.\nname:draft\nname:ok\n.\nname:new\n.\n").finish()
    assert seen == ["handler", "bad", "first:ok", "ok", "new"]


@pytest.mark.parametrize("operator", ["=items", "!items", "?0", "&items", "+0", "~keep>>other", "^keep>>other",
                                     "%keep>other", "'addr value", ">'addr", "@items>?0", "@items>'addr"])
def test_data_rejects_unsupported_operators_after_committed_phases(operator):
    seen, handled = [], []
    selector = XaiopSelector(operators="data").subscribe(["keep"], on_value=lambda v, c: seen.append(v), on_error=handled.append)
    with pytest.raises(XaiopSelectorError) as error:
        selector.push(f">\nkeep:1\n.\n>items-\n{operator}\n")
    assert (error.value.code, error.value.line, error.value.phase, error.value.path) == ("unsupported-operator", 5, None, None)
    assert seen == [1] and handled == []
    with pytest.raises(XaiopSelectorError, match="closed"):
        selector.finish()


def test_data_matches_keys_exactly_and_still_tracks_off_path_shape(mode):
    wire = (">\n>profile\nnames:ignore\nname:ok\nname :ignore\n>other-\n:old\n.\n"
            "@profile\nother:replace\n@profile>other\n>nested\n<\n<\nname:final\n.\n"
            "@.hidden>name-\nchild:yes\n.\n>'ordinary\nname:quote")
    paths = [["profile", "name"], [".hidden", "name-", "child"], ["'ordinary", "name"]]
    assert collect(paths, byte_chunks(wire, 1), operators=mode) == reference(wire, paths)


@pytest.mark.parametrize("reverse", [False, True])
def test_retired_array_snapshots_compact_without_losing_indexes(reverse):
    wire = (">\n>rows-\nfirst:1\n-\n:null\n<\n>\nname:a\n<\n.\n"
            "@rows\nname:b\n.\n@rows\n:4\n.\n")
    first = [["rows", 0], ["rows", 1], ["rows"]]
    if reverse:
        first.reverse()
    rest = [["rows", 2, "name"], ["rows", 3], ["rows", 4]]
    values = []
    selector = XaiopSelector(operators="data")
    for path in first + rest:
        selector.subscribe(path, take="first" if path in first else "all", on_value=lambda v, c: values.append(v))
    for chunk in byte_chunks(wire, 1):
        selector.push(chunk)
    selector.finish()
    assert values == [e["value"] for e in reference(wire, first + rest) if e["phase"] == 1 or e["index"] >= len(first)]


def test_recursive_pruning_keeps_named_shape_and_drops_detached_array_elements():
    seen = []
    selector = XaiopSelector(operators="data")
    selector.subscribe([], take="first", on_value=lambda v, c: seen.append(v))
    selector.subscribe(["rows", 2], take="first", on_value=lambda v, c: seen.append(v))
    selector.subscribe(["rows", 3], on_value=lambda v, c: seen.append(v))
    selector.push(">\n>unused-\n:original\n.\n>rows-\n>\n>ignored-\n-\n:no\n<\n<nested\nname:no\n"
                  "@rows\n:discard\n.\n@unused\n:must-still-be-array\n.\n@rows\n:null\n.\n@rows\n:live\n.\n").finish()
    assert seen == [{"unused": ["original"]}, None, "live"]


def test_whole_array_snapshots_stay_isolated_across_subscriptions_and_appends(mode):
    snapshots = []

    def mutate(items, _):
        items[0]["id"] = 99
        items.append("local")

    selector = XaiopSelector(operators=mode)
    selector.subscribe(["rows"], on_value=mutate)
    selector.subscribe(["rows"], on_value=lambda items, ctx: snapshots.append(items))
    selector.push(">\n>rows-\nid:1\n.\n").push("@rows\n:null\n.\n").finish()
    assert snapshots == [[{"id": 1}], [{"id": 1}, None]]


def test_lifecycle_validation_is_non_consuming():
    with pytest.raises(TypeError):
        XaiopSelector(operators="auto")
    selector = XaiopSelector()

    def on_value(v, c):
        pass

    for path in ("x", [True], [-1], [1.0], [None], [2**53], [{}], b"x"):
        with pytest.raises(TypeError):
            selector.subscribe(path, on_value=on_value)
    for opts in ({"take": "last"}, {"type": []}, {"type": "unknown"},
                 {"take": "first", "constant": "verify"}, {"map": False}, {"constant": True}):
        with pytest.raises(TypeError):
            selector.subscribe(["x"], on_value=on_value, **opts)
    assert selector.push("").push(b"").subscribe(["x"], on_value=on_value).push("x:1") is selector
    with pytest.raises(TypeError):
        selector.subscribe(["late"], on_value=on_value)
    with pytest.raises(TypeError):
        selector.push(b"\n")
    with pytest.raises(TypeError):
        selector.push(memoryview(b"1234")[::2])
    assert selector.push("\n.\n").finish() is selector
    with pytest.raises(XaiopSelectorError, match="closed"):
        selector.push("x:2")


def test_awaitable_reentrant_and_failed_error_handlers_close(mode):
    async def async_map(v, c):
        raise ValueError("must not run")

    async def async_generator(v, c):
        yield v

    for mapper in (async_map, async_generator, lambda v, c: Future()):
        selector = XaiopSelector(operators=mode).subscribe(["x"], map=mapper, on_value=lambda v, c: pytest.fail("unexpected"))
        with pytest.raises(XaiopSelectorError) as error:
            selector.push("x:1\n.\n")
        assert (error.value.code, error.value.line) == ("handler", 2)
        assert isinstance(error.value.cause, TypeError)
        with pytest.raises(XaiopSelectorError, match="closed"):
            selector.finish()

    selector = XaiopSelector(operators=mode)
    selector.subscribe(["x"], on_value=lambda v, c: selector.push("x:2"))
    with pytest.raises(XaiopSelectorError) as error:
        selector.push("x:1\n.\n")
    assert error.value.code == "handler" and error.value.cause.code == "busy"

    def fail(error):
        assert error.code == "type"
        raise LookupError("on_error failure")

    selector = XaiopSelector(operators=mode).subscribe(["x"], type="bool", on_value=lambda v, c: None, on_error=fail)
    with pytest.raises(XaiopSelectorError, match="on_error callback failed") as error:
        selector.push("x:1").finish()
    assert error.value.code == "handler" and isinstance(error.value.cause, LookupError)
    with pytest.raises(XaiopSelectorError, match="closed"):
        selector.finish()


def test_data_memory_and_conversion_stay_bounded_for_sparse_and_huge_ignored_values(monkeypatch):
    from xaiop import _selector_data

    parse = _selector_data.parse_value
    converted, seen = [], []

    def tracked(value, **options):
        converted.append(len(value))
        return parse(value, **options)

    monkeypatch.setattr(_selector_data, "parse_value", tracked)
    selector = XaiopSelector(operators="data")
    selector.subscribe(["name"], take="first", on_value=lambda v, c: seen.append(v))
    selector.subscribe(["rows", 40_000, "id"], on_value=lambda v, c: seen.append(v))
    payload = b"9" * (128 * 1024)
    single_push = payload * 96
    slots = b">\n>nested-\n:123\n<\n<\n" * 2000

    tracemalloc.start()
    try:
        selector.push(b">\nname:ok\nignore:").push(single_push).push(b"\n.\nname:")
        for _ in range(96):
            selector.push(payload)
        selector.push(b"\n#").push(single_push).push(b"\n>rows-\n")
        for _ in range(20):
            selector.push(slots)
        selector.push(b"id:42\n.\n").finish()
        _, peak = tracemalloc.get_traced_memory()
    finally:
        tracemalloc.stop()

    # Neither the input buffers above nor the consumer's retained results
    # are parser allocations. A full line or detached tree blows this bound.
    assert seen == ["ok", 42] and converted == [2, 2]
    assert peak < 2 * 1024 * 1024
