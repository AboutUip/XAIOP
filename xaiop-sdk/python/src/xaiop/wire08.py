"""Protocol 0.8 path, address, insert, move, copy, and rename operations.

Checks finish before the first write. A failed check leaves the tree and
cursor as they were at the start of the line. Element addresses live beside
arrays and never appear in materialized JSON.
"""

from __future__ import annotations

import re
from functools import cmp_to_key
from typing import Any

from .clone import clone_json
from .errors import XaiopSyntaxError

_parse_mod: Any = None
# Wire label whitespace matches ECMAScript's whitespace and line terminators;
# U+001F is a label escape, not whitespace on the wire.
_LABEL_WHITESPACE = re.compile(r"[\t-\r \u00a0\u1680\u2000-\u200a\u2028\u2029\u202f\u205f\u3000\ufeff]")


def _p() -> Any:
    global _parse_mod
    if _parse_mod is None:
        from . import parse as parse_mod

        _parse_mod = parse_mod
    return _parse_mod


def assert_wire_name(name: str, line_no: int, symbol_keys: bool = False) -> None:
    """Validate a decoded name in a structural 0.8 line."""
    if not name or _LABEL_WHITESPACE.search(name) or ":" in name:
        raise XaiopSyntaxError(f"invalid label name: {name!r}", line=line_no)
    if not symbol_keys and ("@" in name or "&" in name):
        raise XaiopSyntaxError(f"invalid label name: {name!r}", line=line_no)


def _is_index_selector(text: str) -> bool:
    if not text:
        return False
    for ch in text:
        if ch < "0" or ch > "9":
            return False
    return not (len(text) > 1 and text[0] == "0")


def _is_addr_forbidden(cp: int) -> bool:
    return cp in (
        0x3E,
        0x3C,
        0x3D,
        0x21,
        0x26,
        0x3A,
        0x27,
        0x3F,
        0x23,
        0x40,
        0x25,
        0x2B,
        0x7E,
        0x5E,
        0x2E,
    )


def is_valid_address(addr: str) -> bool:
    if not addr:
        return False
    last = 0
    for ch in addr:
        cp = ord(ch)
        if cp <= 0x20 or _is_addr_forbidden(cp):
            return False
        last = cp
    return last != 0x2D


def json_kind(value: Any) -> str:
    if isinstance(value, list):
        return "array"
    if isinstance(value, dict):
        return "object"
    return "scalar"


def frame_for_value(value: Any, via_key: str | None, via_index: int | None) -> Any:
    return _p().Frame(json_kind(value), value, via_key=via_key, via_index=via_index)


def path_has_typed_segment(path: str, symbol_keys: bool) -> bool:
    if not path:
        return False
    for raw in path.split(">"):
        if not raw:
            continue
        if symbol_keys and ord(raw[0]) == 0x1F:
            continue
        head = ord(raw[0])
        if head == 0x3F or head == 0x27:
            return True
    return False


def split_typed_segments(
    path: str, line_no: int, op: str, symbol_keys: bool
) -> list[dict[str, Any]]:
    if not path:
        raise XaiopSyntaxError(f"empty {op} path", line=line_no)
    parts = path.split(">")
    if (
        ">>" in path
        or path.startswith(">")
        or path.endswith(">")
        or any(len(part) == 0 for part in parts)
    ):
        raise XaiopSyntaxError(f"invalid {op} path: {path!r}", line=line_no)
    return [classify_typed_segment(raw, line_no, op, symbol_keys) for raw in parts]


def classify_typed_segment(
    raw: str, line_no: int, op: str, symbol_keys: bool
) -> dict[str, Any]:
    if symbol_keys and raw and ord(raw[0]) == 0x1F:
        key = raw[1:]
        assert_wire_name(key, line_no, True)
        return {"kind": "key", "key": key}
    if raw and ord(raw[0]) == 0x3F:
        rest = raw[1:]
        if not _is_index_selector(rest):
            raise XaiopSyntaxError(
                f"invalid {op} path segment: {raw!r}", line=line_no
            )
        return {"kind": "index", "index": int(rest)}
    if raw and ord(raw[0]) == 0x27:
        return {"kind": "quoted", "text": raw}
    assert_wire_name(raw, line_no, symbol_keys)
    return {"kind": "key", "key": raw}


def resolve_against(seg: dict[str, Any], parent_kind: str) -> dict[str, Any]:
    if seg["kind"] == "index":
        return seg
    if seg["kind"] == "quoted":
        addr = seg["text"][1:]
        if parent_kind == "array" and is_valid_address(addr):
            return {"kind": "addr", "addr": addr}
        return {"kind": "key", "key": seg["text"]}
    return seg


def next_wants_array_slot(seg: dict[str, Any] | None) -> bool:
    if not seg:
        return False
    if seg["kind"] == "index":
        return True
    if seg["kind"] == "quoted" and is_valid_address(seg["text"][1:]):
        return True
    return False


def contains_node(root: Any, target: Any) -> bool:
    if root is target:
        return True
    if isinstance(root, list):
        return any(contains_node(child, target) for child in root)
    if isinstance(root, dict):
        return any(contains_node(child, target) for child in root.values())
    return False


def _index_of(parser: Any, arr: list[Any], resolved: dict[str, Any]) -> int:
    if resolved["kind"] == "index":
        return resolved["index"]
    return parser._addr_index(arr, resolved["addr"])


def append_addressed_object(parser: Any, addr: str) -> None:
    if not is_valid_address(addr):
        raise XaiopSyntaxError(
            f"invalid element address: {addr!r}", line=parser.line_no
        )
    stacks = parser.broadcast_stacks if parser.broadcast_stacks else [parser.stack]
    counts: dict[int, int] = {}
    for st in stacks:
        cur = st[-1] if st else None
        if not cur or cur.kind != "array":
            raise XaiopSyntaxError(
                ">'addr requires an array Cursor", line=parser.line_no
            )
        arr = cur.value
        if parser._addr_index(arr, addr) >= 0:
            raise XaiopSyntaxError(
                f"duplicate element address: {addr!r}", line=parser.line_no
            )
        counts[id(arr)] = counts.get(id(arr), 0) + 1
    for count in counts.values():
        if count > 1:
            raise XaiopSyntaxError(
                f"duplicate element address: {addr!r}", line=parser.line_no
            )

    def apply() -> None:
        arr = parser.current().value
        obj: dict[str, Any] = {}
        arr.append(obj)
        parser._note_push(arr, addr)
        parser.stack.append(
            _p().Frame("object", obj, via_index=len(arr) - 1)
        )

    if parser.broadcast_stacks is None:
        apply()
    else:
        parser.run_on_cursors(apply)


def append_addressed_scalar(parser: Any, line: str) -> None:
    body = line[1:]
    space = body.find(" ")
    if space <= 0:
        raise XaiopSyntaxError(
            "addressed scalar requires one space after the address",
            line=parser.line_no,
        )
    addr = body[:space]
    if not is_valid_address(addr):
        raise XaiopSyntaxError(
            f"invalid element address: {addr!r}", line=parser.line_no
        )
    value = _p().parse_value(body[space + 1 :], line_no=parser.line_no)
    stacks = parser.broadcast_stacks if parser.broadcast_stacks else [parser.stack]
    counts: dict[int, int] = {}
    for st in stacks:
        cur = st[-1] if st else None
        if not cur or cur.kind != "array":
            raise XaiopSyntaxError(
                "'addr value requires an array Cursor", line=parser.line_no
            )
        arr = cur.value
        if parser._addr_index(arr, addr) >= 0:
            raise XaiopSyntaxError(
                f"duplicate element address: {addr!r}", line=parser.line_no
            )
        counts[id(arr)] = counts.get(id(arr), 0) + 1
    for count in counts.values():
        if count > 1:
            raise XaiopSyntaxError(
                f"duplicate element address: {addr!r}", line=parser.line_no
            )

    def apply() -> None:
        arr = parser.current().value
        arr.append(value)
        parser._note_push(arr, addr)

    if parser.broadcast_stacks is None:
        apply()
    else:
        parser.run_on_cursors(apply)


def insert_empty(parser: Any, line: str) -> None:
    parser.require_not_broadcast("+")
    body = line[1:]
    quote = body.find("'")
    n_str = body if quote == -1 else body[:quote]
    addr = None if quote == -1 else body[quote + 1 :]
    if not _is_index_selector(n_str):
        raise XaiopSyntaxError(f"invalid insert index: {line!r}", line=parser.line_no)
    if addr is not None and not is_valid_address(addr):
        raise XaiopSyntaxError(
            f"invalid element address: {addr!r}", line=parser.line_no
        )
    if not parser.stack or parser.current().kind != "array":
        raise XaiopSyntaxError("+ requires an array Cursor", line=parser.line_no)
    arr = parser.current().value
    index = int(n_str)
    if index > len(arr):
        raise XaiopSyntaxError(
            f"insert index out of range: {n_str}", line=parser.line_no
        )
    if addr is not None and parser._addr_index(arr, addr) >= 0:
        raise XaiopSyntaxError(
            f"duplicate element address: {addr!r}", line=parser.line_no
        )
    obj: dict[str, Any] = {}
    arr.insert(index, obj)
    parser._note_insert(arr, index, addr)
    parser.stack.append(_p().Frame("object", obj, via_index=index))


def rename(parser: Any, line: str) -> None:
    parser.require_not_broadcast("%")
    body = line[1:]
    gt = body.find(">")
    if gt <= 0 or gt != body.rfind(">") or gt == len(body) - 1:
        raise XaiopSyntaxError(f"invalid rename: {line!r}", line=parser.line_no)
    old_name = parser._logical_name(body[:gt])
    new_name = parser._logical_name(body[gt + 1 :])
    assert_wire_name(old_name, parser.line_no, parser.symbol_keys)
    assert_wire_name(new_name, parser.line_no, parser.symbol_keys)
    if old_name == new_name:
        raise XaiopSyntaxError("rename target is the same label", line=parser.line_no)
    if not parser.stack:
        raise XaiopSyntaxError(
            "% requires an object or fragment Cursor", line=parser.line_no
        )
    cur = parser.current()
    if cur.kind not in ("object", "fragment"):
        raise XaiopSyntaxError(
            "% requires an object or fragment Cursor", line=parser.line_no
        )
    obj = cur.value
    if old_name not in obj:
        raise XaiopSyntaxError(
            f"rename source missing: {old_name!r}", line=parser.line_no
        )
    if new_name in obj:
        raise XaiopSyntaxError(
            f"rename target exists: {new_name!r}", line=parser.line_no
        )
    entries = list(obj.items())
    obj.clear()
    for key, value in entries:
        obj[new_name if key == old_name else key] = value
    stacks = parser.broadcast_stacks if parser.broadcast_stacks else [parser.stack]
    for st in stacks:
        for i in range(1, len(st)):
            if st[i - 1].value is obj and st[i].via_key == old_name:
                st[i].via_key = new_name


def move_or_copy(parser: Any, line: str, copy: bool) -> None:
    parser.require_not_broadcast("^" if copy else "~")
    body = line[1:]
    parts = body.split(">>")
    if len(parts) != 2 or not parts[0] or not parts[1]:
        raise XaiopSyntaxError(
            "move/copy requires exactly one >>", line=parser.line_no
        )
    op = "^" if copy else "~"
    src_segs = split_typed_segments(parts[0], parser.line_no, op, parser.symbol_keys)
    dst_segs = split_typed_segments(parts[1], parser.line_no, op, parser.symbol_keys)
    src = resolve_source(parser, src_segs)
    plan = plan_dest(parser, dst_segs, src, copy)
    carried = src["via"]["addr"] if src["via"]["mode"] == "index" else None
    if not copy and carried:
        if plan["mode"] != "index":
            raise XaiopSyntaxError(
                "element address requires an array slot", line=parser.line_no
            )
        exist = parser._addr_index(plan["finalParent"], carried)
        if exist >= 0 and not (
            plan["finalParent"] is src["parent"] and exist == src["via"]["index"]
        ):
            raise XaiopSyntaxError(
                f"duplicate element address: {carried!r}", line=parser.line_no
            )
    plan["addr"] = None if copy else carried
    commit_move(parser, src, plan, copy)


def abs_root(parser: Any) -> dict[str, Any]:
    if parser.doc_kind not in ("object", "array"):
        raise XaiopSyntaxError(
            "absolute path requires an object or array document",
            line=parser.line_no,
        )
    return {
        "node": parser.root,
        "kind": "array" if isinstance(parser.root, list) else "object",
    }


def resolve_source(parser: Any, segments: list[dict[str, Any]]) -> dict[str, Any]:
    root = abs_root(parser)
    node = root["node"]
    kind = root["kind"]
    via = None
    parent = None
    for i, seg in enumerate(segments):
        last = i == len(segments) - 1
        resolved = resolve_against(seg, kind)
        if resolved["kind"] == "addr" and last:
            raise XaiopSyntaxError(
                "move/copy final segment cannot be an address", line=parser.line_no
            )
        if resolved["kind"] in ("index", "addr"):
            if kind != "array":
                raise XaiopSyntaxError("index requires an array", line=parser.line_no)
            arr = node
            idx = _index_of(parser, arr, resolved)
            if idx < 0 or idx >= len(arr):
                raise XaiopSyntaxError(
                    "move/copy source missing", line=parser.line_no
                )
            parent = arr
            via = {"mode": "index", "index": idx, "addr": parser._addr_at(arr, idx)}
            node = arr[idx]
            kind = json_kind(node)
            continue
        if kind == "array":
            raise XaiopSyntaxError(
                "cannot descend a key through an array", line=parser.line_no
            )
        if kind != "object":
            raise XaiopSyntaxError(
                "cannot descend through a scalar", line=parser.line_no
            )
        obj = node
        if resolved["key"] not in obj:
            raise XaiopSyntaxError("move/copy source missing", line=parser.line_no)
        parent = obj
        via = {"mode": "key", "key": resolved["key"], "addr": None}
        node = obj[resolved["key"]]
        kind = json_kind(node)
    return {"parent": parent, "via": via, "value": node, "kind": kind}


def plan_dest(
    parser: Any, segments: list[dict[str, Any]], src: dict[str, Any], copy: bool
) -> dict[str, Any]:
    Frame = _p().Frame
    root = abs_root(parser)
    node = root["node"]
    kind = root["kind"]
    trail = [frame_for_value(node, None, None)]
    creates: list[dict[str, Any]] = []
    block = None if copy or src["kind"] == "scalar" else src["value"]

    def touch(current: Any) -> None:
        if (
            block is not None
            and isinstance(current, (dict, list))
            and contains_node(block, current)
        ):
            raise XaiopSyntaxError("move into own subtree", line=parser.line_no)

    for i, seg in enumerate(segments):
        last = i == len(segments) - 1
        touch(node)
        resolved = resolve_against(seg, kind)
        if not last and resolved["kind"] in ("index", "addr"):
            if kind != "array":
                raise XaiopSyntaxError("index requires an array", line=parser.line_no)
            arr = node
            idx = _index_of(parser, arr, resolved)
            if idx < 0 or idx >= len(arr):
                raise XaiopSyntaxError(
                    "move/copy path missing", line=parser.line_no
                )
            el = arr[idx]
            ek = json_kind(el)
            if ek == "scalar":
                raise XaiopSyntaxError(
                    "cannot descend through a scalar", line=parser.line_no
                )
            touch(el)
            trail.append(frame_for_value(el, None, idx))
            node = el
            kind = ek
            continue
        if not last and resolved["kind"] == "key":
            if kind == "array":
                raise XaiopSyntaxError(
                    "cannot descend a key through an array", line=parser.line_no
                )
            if kind != "object":
                raise XaiopSyntaxError(
                    "cannot descend through a scalar", line=parser.line_no
                )
            obj = node
            if resolved["key"] not in obj:
                phantom: dict[str, Any] = {}
                creates.append(
                    {"parent": obj, "key": resolved["key"], "value": phantom}
                )
                trail.append(frame_for_value(phantom, resolved["key"], None))
                node = phantom
                kind = "object"
                continue
            child = obj[resolved["key"]]
            ck = json_kind(child)
            if ck == "scalar":
                raise XaiopSyntaxError(
                    "cannot descend through a scalar", line=parser.line_no
                )
            if ck == "array":
                nxt = resolve_against(segments[i + 1], "array")
                if nxt["kind"] == "key":
                    raise XaiopSyntaxError(
                        "cannot descend a key through an array", line=parser.line_no
                    )
                trail.append(Frame("array", child, via_key=resolved["key"]))
                node = child
                kind = "array"
                continue
            touch(child)
            trail.append(Frame("object", child, via_key=resolved["key"]))
            node = child
            kind = "object"
            continue
        if resolved["kind"] == "addr":
            raise XaiopSyntaxError(
                "move/copy final segment cannot be an address", line=parser.line_no
            )
        if resolved["kind"] == "index":
            if kind != "array":
                raise XaiopSyntaxError("index requires an array", line=parser.line_no)
            arr = node
            if resolved["index"] > len(arr):
                raise XaiopSyntaxError(
                    "move/copy index out of range", line=parser.line_no
                )
            plan = {
                "creates": creates,
                "trail": trail,
                "finalParent": arr,
                "mode": "index",
                "index": resolved["index"],
                "sameArray": False,
                "addr": None,
            }
            if src["via"]["mode"] == "index" and src["parent"] is arr:
                si = src["via"]["index"]
                j = resolved["index"]
                if j == si or j == si + 1:
                    raise XaiopSyntaxError(
                        "move/copy does not change position", line=parser.line_no
                    )
                plan["sameArray"] = True
            return plan
        if kind == "array":
            raise XaiopSyntaxError(
                "cannot descend a key through an array", line=parser.line_no
            )
        if kind != "object":
            raise XaiopSyntaxError(
                "cannot descend through a scalar", line=parser.line_no
            )
        obj = node
        if resolved["key"] in obj:
            raise XaiopSyntaxError("move/copy target exists", line=parser.line_no)
        return {
            "creates": creates,
            "trail": trail,
            "finalParent": obj,
            "mode": "key",
            "key": resolved["key"],
            "index": 0,
            "sameArray": False,
            "addr": None,
        }
    raise XaiopSyntaxError("move/copy path missing", line=parser.line_no)


def commit_move(parser: Any, src: dict[str, Any], plan: dict[str, Any], copy: bool) -> None:
    value = clone_json(src["value"]) if copy else src["value"]
    addr = plan["addr"]
    if not copy:
        if src["via"]["mode"] == "key":
            del src["parent"][src["via"]["key"]]
        else:
            del src["parent"][src["via"]["index"]]
            parser._note_remove(src["parent"], src["via"]["index"])
    for created in plan["creates"]:
        created["parent"][created["key"]] = created["value"]
    landed = plan["index"]
    if not copy and plan["sameArray"]:
        landed = plan["index"] - 1 if plan["index"] > src["via"]["index"] else plan["index"]
        trail = plan["trail"]
        for i in range(1, len(trail)):
            parent = trail[i - 1]
            fr = trail[i]
            if (
                parent.value is src["parent"]
                and isinstance(fr.via_index, int)
                and fr.via_index > src["via"]["index"]
            ):
                fr.via_index -= 1
    if plan["mode"] == "key":
        plan["finalParent"][plan["key"]] = value
        if json_kind(value) == "scalar":
            parser.stack = list(plan["trail"])
        else:
            parser.stack = plan["trail"] + [frame_for_value(value, plan["key"], None)]
    else:
        plan["finalParent"].insert(landed, value)
        parser._note_insert(plan["finalParent"], landed, addr)
        parser.stack = plan["trail"] + [frame_for_value(value, None, landed)]
    parser.broadcast_stacks = None
    parser.phase = "active"


def exact_typed(parser: Any, segments: list[dict[str, Any]]) -> None:
    plan = plan_exact(parser, segments)
    for edit in plan["edits"]:
        if edit["op"] == "root":
            parser.root = edit["value"]
            parser.doc_kind = "object"
            parser.fragment_entries = None
        elif edit["op"] == "set":
            edit["obj"][edit["key"]] = edit["value"]
    parser.broadcast_stacks = None
    parser.stack = plan["trail"]
    parser.phase = "active"


def plan_exact(parser: Any, segments: list[dict[str, Any]]) -> dict[str, Any]:
    Frame = _p().Frame
    edits: list[dict[str, Any]] = []
    if parser.doc_kind == "none":
        first = resolve_against(segments[0], "object")
        if first["kind"] in ("index", "addr"):
            raise XaiopSyntaxError("@ index requires an array", line=parser.line_no)
        node: Any = {}
        kind = "object"
        edits.append({"op": "root", "value": node})
    elif parser.doc_kind == "fragment":
        node = parser.fragment_entries
        kind = "fragment"
    elif isinstance(parser.root, list):
        node = parser.root
        kind = "array"
    else:
        node = parser.root
        kind = "object"
    trail = [Frame("fragment" if kind == "fragment" else kind, node)]
    for i, seg in enumerate(segments):
        last = i == len(segments) - 1
        resolved = resolve_against(seg, kind)
        if resolved["kind"] in ("index", "addr"):
            if kind != "array":
                raise XaiopSyntaxError("@ index requires an array", line=parser.line_no)
            arr = node
            idx = _index_of(parser, arr, resolved)
            if idx < 0 or idx >= len(arr):
                raise XaiopSyntaxError(
                    "address not found"
                    if resolved["kind"] == "addr"
                    else "@ index out of range",
                    line=parser.line_no,
                )
            el = arr[idx]
            trail.append(frame_for_value(el, None, idx))
            node = el
            kind = json_kind(el)
            continue
        if kind in ("array", "scalar"):
            raise XaiopSyntaxError(
                "@path cannot descend by name while Cursor is inside an array",
                line=parser.line_no,
            )
        obj = node
        key = resolved["key"]
        assert_wire_name(key, parser.line_no, parser.symbol_keys)
        if key not in obj:
            if not last and next_wants_array_slot(segments[i + 1]):
                raise XaiopSyntaxError(
                    "@ index requires an array", line=parser.line_no
                )
            created: dict[str, Any] = {}
            edits.append({"op": "set", "obj": obj, "key": key, "value": created})
            trail.append(Frame("object", created, via_key=key))
            node = created
            kind = "object"
            continue
        existing = obj[key]
        if isinstance(existing, list):
            if not last and next_wants_array_slot(segments[i + 1]):
                trail.append(Frame("array", existing, via_key=key))
                node = existing
                kind = "array"
                continue
            if not last:
                created = {}
                edits.append({"op": "set", "obj": obj, "key": key, "value": created})
                trail.append(Frame("object", created, via_key=key))
                node = created
                kind = "object"
                continue
            trail.append(Frame("array", existing, via_key=key))
            node = existing
            kind = "array"
            continue
        if isinstance(existing, dict):
            trail.append(Frame("object", existing, via_key=key))
            node = existing
            kind = "object"
            continue
        if not last and next_wants_array_slot(segments[i + 1]):
            raise XaiopSyntaxError("@ index requires an array", line=parser.line_no)
        created = {}
        edits.append({"op": "set", "obj": obj, "key": key, "value": created})
        trail.append(Frame("object", created, via_key=key))
        node = created
        kind = "object"
    return {"edits": edits, "trail": trail}


def locate_typed(parser: Any, path: str, segments: list[dict[str, Any]]) -> None:
    tree = parser.fragment_entries if parser.doc_kind == "fragment" else parser.root
    if parser.doc_kind == "fragment":
        root_kind = "fragment"
    elif isinstance(tree, list):
        root_kind = "array"
    else:
        root_kind = "object"
    found = fuzzy_typed(parser, tree, root_kind, segments, [])
    if not found:
        raise XaiopSyntaxError(f"=path not found: {path}", line=parser.line_no)
    parser.stack = found
    parser.phase = "active"


def broadcast_typed(parser: Any, path: str, segments: list[dict[str, Any]]) -> None:
    tree = parser.fragment_entries if parser.doc_kind == "fragment" else parser.root
    if parser.doc_kind == "fragment":
        root_kind = "fragment"
    elif isinstance(tree, list):
        root_kind = "array"
    else:
        root_kind = "object"
    matches: list[list[Any]] = []
    collect_typed_matches(parser, tree, root_kind, segments, matches, [])
    if not matches:
        raise XaiopSyntaxError(f"!path no match: {path}", line=parser.line_no)
    parser.broadcast_stacks = [list(stack) for stack in matches]
    parser.stack = list(parser.broadcast_stacks[0])
    parser.phase = "active"


def delete_typed(parser: Any, segments: list[dict[str, Any]]) -> None:
    if parser.broadcast_stacks:
        stacks = parser.broadcast_stacks
        saved = parser.stack
        plans = []
        for st in stacks:
            cur = st[-1] if st else None
            if not cur or cur.kind not in ("object", "fragment", "array"):
                plans.append({"op": "noop"})
                continue
            plans.append(plan_delete(parser, cur.value, cur.kind, segments))
        parser.stack = saved
        for plan in plans:
            assert_delete_plan(parser, plan)
        apply_delete_plans(parser, plans)
        parser.stack = list(stacks[0])
        return
    if parser.doc_kind == "none":
        return
    if parser.doc_kind == "fragment":
        raise XaiopSyntaxError(
            "&path requires an object document root (fragment root is not allowed)",
            line=parser.line_no,
        )
    kind = "array" if isinstance(parser.root, list) else "object"
    plan = plan_delete(parser, parser.root, kind, segments)
    assert_delete_plan(parser, plan)
    apply_delete_plans(parser, [plan])


def plan_delete(
    parser: Any, node: Any, kind: str, segments: list[dict[str, Any]]
) -> dict[str, Any]:
    for seg in segments[:-1]:
        step = delete_step(parser, node, kind, seg)
        if not step:
            return {"op": "noop"}
        node = step["node"]
        kind = step["kind"]
    resolved = resolve_against(segments[-1], kind)
    if resolved["kind"] == "key":
        if kind not in ("object", "fragment") or resolved["key"] not in node:
            return {"op": "noop"}
        return {
            "op": "delKey",
            "obj": node,
            "key": resolved["key"],
            "target": node[resolved["key"]],
        }
    if kind != "array":
        return {"op": "noop"}
    arr = node
    idx = _index_of(parser, arr, resolved)
    if idx < 0 or idx >= len(arr):
        return {"op": "noop"}
    return {"op": "delIndex", "arr": arr, "index": idx, "target": arr[idx]}


def delete_step(
    parser: Any, node: Any, kind: str, seg: dict[str, Any]
) -> dict[str, Any] | None:
    resolved = resolve_against(seg, kind)
    if resolved["kind"] in ("index", "addr"):
        if kind != "array":
            return None
        arr = node
        idx = _index_of(parser, arr, resolved)
        if idx < 0 or idx >= len(arr):
            return None
        el = arr[idx]
        ek = json_kind(el)
        if ek == "scalar":
            return None
        return {"node": el, "kind": ek}
    if kind not in ("object", "fragment"):
        return None
    if resolved["key"] not in node:
        return None
    child = node[resolved["key"]]
    ck = json_kind(child)
    if ck == "scalar":
        return None
    return {"node": child, "kind": ck}


def assert_delete_plan(parser: Any, plan: dict[str, Any]) -> None:
    if not plan or plan["op"] == "noop":
        return
    target = plan["target"]
    if isinstance(target, (dict, list)):
        parser.assert_delete_not_on_cursor_chain(target)
        return
    if plan["op"] != "delIndex":
        return
    stacks = parser.broadcast_stacks if parser.broadcast_stacks else [parser.stack]
    for st in stacks:
        for i in range(1, len(st)):
            if (
                st[i - 1].kind == "array"
                and st[i - 1].value is plan["arr"]
                and st[i].via_index == plan["index"]
            ):
                raise XaiopSyntaxError(
                    "&path deletes a node on the Cursor chain", line=parser.line_no
                )


def apply_delete_plans(parser: Any, plans: list[dict[str, Any]]) -> None:
    dels: list[dict[str, Any]] = []
    for plan in plans:
        if not plan or plan["op"] == "noop":
            continue
        dup = False
        for prev in dels:
            if (
                plan["op"] == "delKey"
                and prev["op"] == "delKey"
                and prev["obj"] is plan["obj"]
                and prev["key"] == plan["key"]
            ):
                dup = True
            if (
                plan["op"] == "delIndex"
                and prev["op"] == "delIndex"
                and prev["arr"] is plan["arr"]
                and prev["index"] == plan["index"]
            ):
                dup = True
        if not dup:
            dels.append(plan)

    def compare(a: dict[str, Any], b: dict[str, Any]) -> int:
        if (
            a["op"] == "delIndex"
            and b["op"] == "delIndex"
            and a["arr"] is b["arr"]
        ):
            return b["index"] - a["index"]
        return 0

    dels.sort(key=cmp_to_key(compare))
    for plan in dels:
        if plan["op"] == "delKey":
            del plan["obj"][plan["key"]]
        else:
            del plan["arr"][plan["index"]]
            parser._note_remove(plan["arr"], plan["index"])


def trail_with(trail: list[Any], frame: Any) -> list[Any]:
    last = trail[-1] if trail else None
    if last is not None and last.value is frame.value and last.kind == frame.kind:
        return trail
    return trail + [frame]


def fuzzy_typed(
    parser: Any,
    node: Any,
    node_kind: str,
    segments: list[dict[str, Any]],
    trail: list[Any],
) -> list[Any] | None:
    if not segments:
        return trail if trail else None
    Frame = _p().Frame
    head = segments[0]
    rest = segments[1:]
    resolved_head = resolve_against(head, node_kind)
    if resolved_head["kind"] in ("index", "addr"):
        if node_kind != "array":
            raise XaiopSyntaxError("= index requires an array", line=parser.line_no)
        arr = node
        idx = _index_of(parser, arr, resolved_head)
        if idx < 0 or idx >= len(arr):
            raise XaiopSyntaxError("= index out of range", line=parser.line_no)
        el = arr[idx]
        base = trail_with(trail, Frame("array", node))
        el_frame = frame_for_value(el, None, idx)
        if not rest:
            return base + [el_frame]
        ek = json_kind(el)
        if ek == "scalar":
            raise XaiopSyntaxError("= index requires an array", line=parser.line_no)
        return fuzzy_typed(parser, el, ek, rest, base + [el_frame])
    if node_kind == "array":
        frame = Frame("array", node)
        for el in node:
            if isinstance(el, (dict, list)):
                hit = fuzzy_typed(
                    parser, el, json_kind(el), segments, trail_with(trail, frame)
                )
                if hit:
                    return hit
        return None
    if not isinstance(node, dict):
        return None
    key = resolved_head["key"]
    frame = Frame("fragment" if node_kind == "fragment" else "object", node)
    next_trail = trail_with(trail, frame)
    if key in node:
        child = node[key]
        ck = json_kind(child)
        if not rest:
            if ck in ("object", "array"):
                return next_trail + [Frame(ck, child, via_key=key)]
            return next_trail
        if ck in ("object", "array"):
            hit = fuzzy_typed(
                parser,
                child,
                ck,
                rest,
                next_trail + [Frame(ck, child, via_key=key)],
            )
            if hit:
                return hit
    for child in node.values():
        if isinstance(child, (dict, list)):
            hit = fuzzy_typed(parser, child, json_kind(child), segments, next_trail)
            if hit:
                return hit
    return None


def try_exact_typed(
    parser: Any, parent_frame: Any, trail: list[Any], segments: list[dict[str, Any]]
) -> list[Any] | None:
    Frame = _p().Frame
    stack = trail + [parent_frame]
    node = parent_frame.value
    kind = parent_frame.kind
    for i, seg in enumerate(segments):
        last = i == len(segments) - 1
        resolved = resolve_against(seg, kind)
        if resolved["kind"] in ("index", "addr"):
            if kind != "array":
                return None
            arr = node
            idx = _index_of(parser, arr, resolved)
            if idx < 0 or idx >= len(arr):
                return None
            el = arr[idx]
            stack.append(frame_for_value(el, None, idx))
            if last:
                return stack
            ek = json_kind(el)
            if ek == "scalar":
                return None
            node = el
            kind = ek
            continue
        if kind not in ("object", "fragment"):
            return None
        if resolved["key"] not in node:
            return None
        child = node[resolved["key"]]
        ck = json_kind(child)
        if last:
            if ck == "scalar":
                return None
            stack.append(Frame(ck, child, via_key=resolved["key"]))
            return stack
        if ck == "scalar":
            return None
        stack.append(Frame(ck, child, via_key=resolved["key"]))
        node = child
        kind = ck
    return stack


def collect_typed_matches(
    parser: Any,
    node: Any,
    node_kind: str,
    segments: list[dict[str, Any]],
    out: list[list[Any]],
    trail: list[Any],
) -> None:
    if not isinstance(node, (dict, list)):
        return
    Frame = _p().Frame
    if isinstance(node, list) or node_kind == "array":
        frame = Frame("array", node)
        head = segments[0]
        head_is_slot = head["kind"] == "index" or (
            head["kind"] == "quoted" and is_valid_address(head["text"][1:])
        )
        if head_is_slot:
            hit = try_exact_typed(parser, frame, trail, segments)
            if hit:
                out.append(hit)
        for el in node:
            if isinstance(el, (dict, list)):
                collect_typed_matches(
                    parser, el, json_kind(el), segments, out, trail + [frame]
                )
        return
    frame = Frame("fragment" if node_kind == "fragment" else "object", node)
    head = segments[0]
    if head["kind"] == "key":
        start_key = head["key"]
    elif head["kind"] == "quoted":
        start_key = head["text"]
    else:
        start_key = None
    matched = None
    if start_key is not None and start_key in node:
        matched = try_exact_typed(parser, frame, trail, segments)
    if matched:
        out.append(matched)
        for key, child in node.items():
            if key == start_key:
                continue
            if isinstance(child, (dict, list)):
                collect_typed_matches(
                    parser, child, json_kind(child), segments, out, trail + [frame]
                )
        return
    for child in node.values():
        if isinstance(child, (dict, list)):
            collect_typed_matches(
                parser, child, json_kind(child), segments, out, trail + [frame]
            )
