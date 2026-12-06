"""Protocol 0.8 line generator.

Statements and changes reduce to ordered ops, then :func:`compile_ops` writes
the wire. The generator does not diff trees, assign addresses, or merge.
Scalar bytes come from the same formatters as :func:`xaiop.encode.encode_sync`.
``symbol_keys`` / ``symbolKeys`` is the only option and defaults off.
"""

from __future__ import annotations

from typing import Any, Literal, TypedDict

from .encode import (
    _assert_key,
    _format_content,
    _format_scalar_element,
    _is_plain_object,
    format_json_path,
)
from .errors import XaiopEncodeError
from .label_escape import encode_wire_label
from .wire08 import is_valid_address

JsonSlot = None | bool | int | float | str

OP_KIND = {
    "APPEND": "append",
    "INSERT_AT": "insert_at",
    "UPDATE": "update",
    "DELETE": "delete",
    "RENAME": "rename",
    "MOVE": "move",
    "COPY": "copy",
    "SELECT": "select",
}


class XaiopSegment(TypedDict, total=False):
    kind: Literal["key", "index", "address"]
    key: str
    index: int
    address: str


class XaiopSelect(TypedDict, total=False):
    kind: Literal["index", "range", "last", "address", "field"]
    index: int
    start: int
    end: int
    address: str
    key: str
    value: JsonSlot


class XaiopElement(TypedDict, total=False):
    scalar: JsonSlot
    object: list[dict[str, Any]]
    array: list[XaiopElement]


class XaiopOp(TypedDict, total=False):
    op: str
    path: list[XaiopSegment]
    to: list[XaiopSegment]
    select: XaiopSelect | None
    address: str | None
    index: int
    old: str
    new: str
    value: XaiopElement | None


class XaiopStatement(TypedDict, total=False):
    verb: Literal[
        "insert", "insert_at", "update", "delete", "rename", "move", "copy", "select"
    ]
    path: list[XaiopSegment]
    to: list[XaiopSegment]
    select: XaiopSelect | None
    address: str | None
    index: int
    old: str
    new: str
    value: XaiopElement | None


class XaiopChange(TypedDict, total=False):
    verb: Literal["append", "insert", "set", "delete", "rename", "move", "copy"]
    path: list[XaiopSegment]
    to: list[XaiopSegment]
    select: XaiopSelect | None
    address: str | None
    index: int
    old: str
    new: str
    value: XaiopElement | None


_STATEMENT_OP = {
    "insert": OP_KIND["APPEND"],
    "insert_at": OP_KIND["INSERT_AT"],
    "update": OP_KIND["UPDATE"],
    "delete": OP_KIND["DELETE"],
    "rename": OP_KIND["RENAME"],
    "move": OP_KIND["MOVE"],
    "copy": OP_KIND["COPY"],
    "select": OP_KIND["SELECT"],
}

_CHANGE_OP = {
    "append": OP_KIND["APPEND"],
    "insert": OP_KIND["INSERT_AT"],
    "set": OP_KIND["UPDATE"],
    "delete": OP_KIND["DELETE"],
    "rename": OP_KIND["RENAME"],
    "move": OP_KIND["MOVE"],
    "copy": OP_KIND["COPY"],
}

_USED = {
    "append": {"path", "address", "value"},
    "insert_at": {"path", "address", "value", "index"},
    "update": {"path", "select", "value"},
    "delete": {"path", "select"},
    "rename": {"path", "old", "new"},
    "move": {"path", "to"},
    "copy": {"path", "to"},
    "select": {"path", "select"},
}

_SHAPE_KEYS = ("path", "to", "select", "address", "index", "old", "new", "value")


def compile_ops(ops: list[XaiopOp], options: dict[str, Any] | None = None) -> str:
    symbol_keys = _read_options(options)
    if not isinstance(ops, list):
        raise XaiopEncodeError("compileOps requires an array of operations")
    lines: list[str] = []
    for op in ops:
        _emit_op(lines, op, symbol_keys)
    return _finish(lines)


def compile_statement(
    statement: XaiopStatement, options: dict[str, Any] | None = None
) -> str:
    return compile_ops([_statement_to_op(statement)], options)


def compile_changes(
    events: list[XaiopChange], options: dict[str, Any] | None = None
) -> str:
    if not isinstance(events, list):
        raise XaiopEncodeError("compileChanges requires an array of changes")
    return compile_ops([_change_to_op(event) for event in events], options)


def encode_absolute(value: Any, options: dict[str, Any] | None = None) -> str:
    """Dot-absolute encoding. Does not change ``encode_sync``."""
    symbol_keys = _read_options(options)
    if value is None:
        raise XaiopEncodeError("cannot encode null as a document root")
    lines: list[str] = []
    if isinstance(value, list):
        lines.append("-")
        _emit_json_array(lines, value, symbol_keys, [])
        return _finish(lines)
    if not _is_plain_object(value):
        raise XaiopEncodeError(
            "object document root requires a plain object (or use an array root)",
            path="$",
        )
    _walk_absolute(lines, value, [], symbol_keys, False)
    return _finish(lines)


def _emit_op(lines: list[str], op: Any, symbol_keys: bool) -> None:
    if not isinstance(op, dict):
        raise XaiopEncodeError("operation must be an object")
    kind = op.get("op")
    if not isinstance(kind, str) or kind not in _USED:
        raise XaiopEncodeError(f"unknown operation: {kind}")
    _reject_unused(op, kind)
    if kind == OP_KIND["APPEND"]:
        _emit_append(lines, op, symbol_keys)
    elif kind == OP_KIND["INSERT_AT"]:
        _emit_insert_at(lines, op, symbol_keys)
    elif kind == OP_KIND["UPDATE"]:
        _emit_update(lines, op, symbol_keys)
    elif kind == OP_KIND["DELETE"]:
        _emit_delete(lines, op, symbol_keys)
    elif kind == OP_KIND["RENAME"]:
        _emit_rename(lines, op, symbol_keys)
    elif kind == OP_KIND["MOVE"]:
        _emit_transfer(lines, op, symbol_keys, False)
    elif kind == OP_KIND["COPY"]:
        _emit_transfer(lines, op, symbol_keys, True)
    elif kind == OP_KIND["SELECT"]:
        return
    else:
        raise XaiopEncodeError(f"unknown operation: {kind}")


def _emit_append(lines: list[str], op: dict[str, Any], symbol_keys: bool) -> None:
    if op.get("value") is None:
        raise XaiopEncodeError("append requires a value")
    _push_nav(lines, op.get("path"), symbol_keys)
    kind = _element_kind(op["value"])
    where = _path_label(op.get("path"))
    if kind == "scalar":
        payload = _scalar_payload(op["value"]["scalar"], where)
        if op.get("address") is not None:
            lines.append(f"'{_require_address(op['address'])} {payload}")
        else:
            lines.append(_format_scalar_element(op["value"]["scalar"], where))
        return
    if kind == "array":
        if op.get("address") is not None:
            raise XaiopEncodeError("element address is not valid on an appended array")
        lines.append("-")
        _emit_element_array(lines, op["value"]["array"], symbol_keys, where)
        lines.append("<")
        return
    lines.append(
        f">'{_require_address(op['address'])}" if op.get("address") is not None else ">"
    )
    _emit_element_fields(lines, op["value"]["object"], symbol_keys, where)


def _emit_insert_at(lines: list[str], op: dict[str, Any], symbol_keys: bool) -> None:
    if op.get("index") is None:
        raise XaiopEncodeError("insert_at requires an index")
    n = _index_token(op["index"], "insert index")
    if op.get("value") is not None:
        kind = _element_kind(op["value"])
        if kind == "scalar":
            raise XaiopEncodeError("+n does not produce a scalar")
        if kind == "array":
            raise XaiopEncodeError("+n does not produce an array")
    _push_nav(lines, op.get("path"), symbol_keys)
    line = f"+{n}"
    if op.get("address") is not None:
        line += f"'{_require_address(op['address'])}"
    lines.append(line)
    if op.get("value") is not None:
        _emit_element_fields(lines, op["value"]["object"], symbol_keys, _path_label(op.get("path")))


def _emit_update(lines: list[str], op: dict[str, Any], symbol_keys: bool) -> None:
    if op.get("value") is None:
        raise XaiopEncodeError("update requires a value")
    if _element_kind(op["value"]) != "object":
        raise XaiopEncodeError("update writes object content lines")
    _push_nav(lines, op.get("path"), symbol_keys)
    if op.get("select") is not None:
        lines.append(_encode_select(op["select"], symbol_keys))
    _emit_element_fields(lines, op["value"]["object"], symbol_keys, _path_label(op.get("path")))


def _emit_delete(lines: list[str], op: dict[str, Any], symbol_keys: bool) -> None:
    if op.get("select") is not None:
        _push_nav(lines, op.get("path"), symbol_keys)
        lines.append(_encode_select(op["select"], symbol_keys))
        lines.append("&")
        return
    path = _segments_of(op.get("path"), "path")
    if not path:
        raise XaiopEncodeError("delete requires a path or a select")
    lines.append(f"&{_encode_segments(path, symbol_keys)}")


def _emit_rename(lines: list[str], op: dict[str, Any], symbol_keys: bool) -> None:
    if not isinstance(op.get("old"), str) or not isinstance(op.get("new"), str):
        raise XaiopEncodeError("rename requires old and new keys")
    where = _path_label(op.get("path"))
    _assert_key(op["old"], where, symbol_keys)
    _assert_key(op["new"], where, symbol_keys)
    if op["old"] == op["new"]:
        raise XaiopEncodeError("rename target is the same label")
    _push_nav(lines, op.get("path"), symbol_keys)
    lines.append(
        f"%{encode_wire_label(op['old'], symbol_keys)}>{encode_wire_label(op['new'], symbol_keys)}"
    )


def _emit_transfer(
    lines: list[str], op: dict[str, Any], symbol_keys: bool, copy: bool
) -> None:
    verb = "copy" if copy else "move"
    src = _segments_of(op.get("path"), "path")
    dst = _segments_of(op.get("to"), "to")
    if not src or not dst:
        raise XaiopEncodeError(f"{verb} requires path and to")
    head = "^" if copy else "~"
    lines.append(
        f"{head}{_encode_segments(src, symbol_keys)}>>{_encode_segments(dst, symbol_keys)}"
    )


def _push_nav(lines: list[str], path: Any, symbol_keys: bool) -> None:
    segs = _segments_of(path, "path")
    if not segs:
        return
    lines.append(f"@{_encode_segments(segs, symbol_keys)}")


def _encode_select(select: Any, symbol_keys: bool) -> str:
    if not isinstance(select, dict):
        raise XaiopEncodeError("select must be an object")
    kind = select.get("kind")
    if kind == "index":
        return f"?{_index_token(select.get('index'), 'select index')}"
    if kind == "range":
        start = _index_token(select.get("start"), "select range start")
        end = _index_token(select.get("end"), "select range end")
        if int(start) > int(end):
            raise XaiopEncodeError("select range start is greater than end")
        return f"?{start}..{end}"
    if kind == "last":
        return "?-1"
    if kind == "address":
        return f"?'{_require_address(select.get('address'))}"
    if kind == "field":
        if not isinstance(select.get("key"), str):
            raise XaiopEncodeError("select field requires a key")
        _assert_key(select["key"], "select", symbol_keys)
        if "value" not in select:
            raise XaiopEncodeError(
                "scalar slot must be null, boolean, number, or string", path="select"
            )
        _assert_json_slot(select["value"], "select")
        return (
            "?"
            + _format_content(
                encode_wire_label(select["key"], symbol_keys), select["value"], "select"
            )
        )
    raise XaiopEncodeError(f"unknown select kind: {kind}")


def _emit_element_fields(
    lines: list[str], fields: Any, symbol_keys: bool, path: str
) -> None:
    if not isinstance(fields, list):
        raise XaiopEncodeError("object fields must be an ordered array", path=path)
    for field in fields:
        if not isinstance(field, dict) or not isinstance(field.get("key"), str):
            raise XaiopEncodeError("object field must be {key, value}", path=path)
        child = f"{path}.{field['key']}" if path else field["key"]
        _assert_key(field["key"], child, symbol_keys)
        _write_keyed_element(
            lines,
            encode_wire_label(field["key"], symbol_keys),
            field.get("value"),
            symbol_keys,
            child,
        )


def _write_keyed_element(
    lines: list[str], wire_key: str, value: Any, symbol_keys: bool, path: str
) -> None:
    kind = _element_kind(value)
    if kind == "scalar":
        lines.append(_format_content(wire_key, value["scalar"], path))
        return
    if kind == "array":
        lines.append(f">{wire_key}-")
        _emit_element_array(lines, value["array"], symbol_keys, path)
        lines.append("<")
        return
    lines.append(f">{wire_key}")
    _emit_element_fields(lines, value["object"], symbol_keys, path)
    lines.append("<")


def _emit_element_array(
    lines: list[str], elements: Any, symbol_keys: bool, path: str
) -> None:
    if not isinstance(elements, list):
        raise XaiopEncodeError("array elements must be an array", path=path)
    for i, el in enumerate(elements):
        child = f"{path}[{i}]"
        kind = _element_kind(el)
        if kind == "scalar":
            lines.append(_format_scalar_element(el["scalar"], child))
            continue
        if kind == "array":
            lines.append("-")
            _emit_element_array(lines, el["array"], symbol_keys, child)
            lines.append("<")
            continue
        lines.append(">")
        _emit_element_fields(lines, el["object"], symbol_keys, child)
        lines.append("<")


def _walk_absolute(
    lines: list[str],
    obj: dict[str, Any],
    path: list[str],
    symbol_keys: bool,
    inside: bool,
) -> None:
    for key, val in obj.items():
        child_segs = path + [key]
        child_path = format_json_path(child_segs)
        _assert_key(key, child_path, symbol_keys)
        wire_key = encode_wire_label(key, symbol_keys)
        if _is_json_scalar(val):
            if not inside:
                lines.append(".")
                if path:
                    lines.append(f"@{_encode_abs_path(path, symbol_keys)}")
            lines.append(_format_content(wire_key, val, child_path))
            inside = len(path) > 0
            continue
        if _is_plain_object(val):
            lines.append(".")
            lines.append(f"@{_encode_abs_path(child_segs, symbol_keys)}")
            _walk_absolute(lines, val, child_segs, symbol_keys, True)
            inside = False
            continue
        if isinstance(val, list):
            if not inside:
                lines.append(".")
                if path:
                    lines.append(f"@{_encode_abs_path(path, symbol_keys)}")
            lines.append(f">{wire_key}-")
            _emit_json_array(lines, val, symbol_keys, child_segs)
            lines.append("<")
            inside = len(path) > 0
            continue
        raise XaiopEncodeError(
            f"unsupported value type: {_type_name(val)}", path=child_path
        )


def _emit_json_array(
    lines: list[str], arr: list[Any], symbol_keys: bool, segs: list[Any]
) -> None:
    for i, el in enumerate(arr):
        el_segs = segs + [i]
        el_path = format_json_path(el_segs)
        if _is_json_scalar(el):
            lines.append(_format_scalar_element(el, el_path))
            continue
        if isinstance(el, list):
            lines.append("-")
            _emit_json_array(lines, el, symbol_keys, el_segs)
            lines.append("<")
            continue
        if _is_plain_object(el):
            lines.append(">")
            _emit_json_fields(lines, el, symbol_keys, el_segs)
            lines.append("<")
            continue
        raise XaiopEncodeError(
            f"unsupported value type: {_type_name(el)}", path=el_path
        )


def _emit_json_fields(
    lines: list[str], obj: dict[str, Any], symbol_keys: bool, segs: list[Any]
) -> None:
    for key, val in obj.items():
        child_segs = segs + [key]
        child_path = format_json_path(child_segs)
        _assert_key(key, child_path, symbol_keys)
        wire_key = encode_wire_label(key, symbol_keys)
        if _is_json_scalar(val):
            lines.append(_format_content(wire_key, val, child_path))
            continue
        if isinstance(val, list):
            lines.append(f">{wire_key}-")
            _emit_json_array(lines, val, symbol_keys, child_segs)
            lines.append("<")
            continue
        if _is_plain_object(val):
            lines.append(f">{wire_key}")
            _emit_json_fields(lines, val, symbol_keys, child_segs)
            lines.append("<")
            continue
        raise XaiopEncodeError(
            f"unsupported value type: {_type_name(val)}", path=child_path
        )


def _encode_segments(segments: list[Any], symbol_keys: bool) -> str:
    return ">".join(
        _encode_segment(seg, symbol_keys, f"path[{i}]") for i, seg in enumerate(segments)
    )


def _encode_abs_path(keys: list[str], symbol_keys: bool) -> str:
    return ">".join(encode_wire_label(key, symbol_keys) for key in keys)


def _encode_segment(seg: Any, symbol_keys: bool, where: str) -> str:
    if not isinstance(seg, dict):
        raise XaiopEncodeError("path segment must be an object", path=where)
    if seg.get("kind") == "key":
        _assert_key(seg.get("key"), where, symbol_keys)
        return encode_wire_label(seg["key"], symbol_keys)
    if seg.get("kind") == "index":
        return f"?{_index_token(seg.get('index'), 'path index')}"
    if seg.get("kind") == "address":
        return f"'{_require_address(seg.get('address'))}"
    raise XaiopEncodeError(
        f"unknown path segment kind: {seg.get('kind')}", path=where
    )


def _element_kind(value: Any) -> str:
    if not isinstance(value, dict):
        raise XaiopEncodeError("value must be {scalar}, {object}, or {array}")
    has_scalar = "scalar" in value
    has_object = "object" in value
    has_array = "array" in value
    if (has_scalar + has_object + has_array) != 1:
        raise XaiopEncodeError(
            "value must be exactly one of {scalar}, {object}, or {array}"
        )
    if has_scalar:
        _assert_json_slot(value["scalar"], "value")
        return "scalar"
    if has_object:
        return "object"
    return "array"


def _scalar_payload(value: Any, path: str) -> str:
    _assert_json_slot(value, path)
    return _format_scalar_element(value, path)[1:]


def _assert_json_slot(value: Any, path: str) -> None:
    if value is None or isinstance(value, (bool, int, float, str)):
        return
    raise XaiopEncodeError(
        "scalar slot must be null, boolean, number, or string", path=path
    )


def _is_json_scalar(value: Any) -> bool:
    return value is None or isinstance(value, (bool, int, float, str))


def _index_token(n: Any, what: str) -> str:
    if isinstance(n, bool) or isinstance(n, float):
        if isinstance(n, bool) or not n.is_integer() or abs(n) > 2**53:
            raise XaiopEncodeError(f"{what} must be a non-negative integer")
        n = int(n)
    if isinstance(n, bool) or not isinstance(n, int) or n < 0 or n > 2**53 - 1:
        raise XaiopEncodeError(f"{what} must be a non-negative integer")
    return str(n)


def _require_address(addr: Any) -> str:
    if not isinstance(addr, str) or not is_valid_address(addr):
        raise XaiopEncodeError(f"invalid element address: {addr!r}")
    return addr


def _segments_of(path: Any, label: str) -> list[Any]:
    if path is None:
        return []
    if not isinstance(path, list):
        raise XaiopEncodeError(f"{label} must be an array of segments")
    return path


def _path_label(path: Any) -> str:
    if not isinstance(path, list) or not path:
        return "$"
    segs: list[str | int] = []
    for seg in path:
        if not isinstance(seg, dict):
            return "$"
        if seg.get("kind") == "key":
            segs.append(seg.get("key"))
        elif seg.get("kind") == "index":
            segs.append(seg.get("index"))
        elif seg.get("kind") == "address":
            segs.append(f"'{seg.get('address')}")
    return format_json_path(segs)


def _reject_unused(op: dict[str, Any], kind: str) -> None:
    used = _USED[kind]
    for key in _SHAPE_KEYS:
        if op.get(key) is not None and key not in used:
            raise XaiopEncodeError(f"{kind} does not use {key}")


def _statement_to_op(statement: Any) -> dict[str, Any]:
    if not isinstance(statement, dict):
        raise XaiopEncodeError("statement must be an object")
    op = _STATEMENT_OP.get(statement.get("verb"))
    if not op:
        raise XaiopEncodeError(f"unknown statement verb: {statement.get('verb')}")
    return _copy_shape(op, statement)


def _change_to_op(event: Any) -> dict[str, Any]:
    if not isinstance(event, dict):
        raise XaiopEncodeError("change must be an object")
    op = _CHANGE_OP.get(event.get("verb"))
    if not op:
        raise XaiopEncodeError(f"unknown change verb: {event.get('verb')}")
    return _copy_shape(op, event)


def _copy_shape(op: str, source: dict[str, Any]) -> dict[str, Any]:
    out: dict[str, Any] = {"op": op}
    for key in _SHAPE_KEYS:
        if key in source:
            out[key] = source[key]
    return out


def _read_options(options: dict[str, Any] | None) -> bool:
    if options is None:
        return False
    if not isinstance(options, dict):
        raise XaiopEncodeError("options must be an object")
    for key in options:
        if key not in ("symbol_keys", "symbolKeys"):
            raise XaiopEncodeError(f"unknown option: {key}")
    if "symbolKeys" in options:
        return options["symbolKeys"] is True
    return options.get("symbol_keys") is True


def _finish(lines: list[str]) -> str:
    if not lines:
        return ""
    return "\n".join(lines) + "\n"


def _type_name(value: Any) -> str:
    if value is None:
        return "null"
    if isinstance(value, list):
        return "array"
    return type(value).__name__
