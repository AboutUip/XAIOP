"""Byte-level consumer. The sealed wire is unchanged.

Structure lines commit at the physical newline. Content bytes after the first
colon are delivered before that newline; typing still waits for the newline.

``walk`` keeps a key stack and rejects address operators (``= @ ! ? &``).
``addressable`` feeds each finished line to :class:`LiveParser`.
"""

from __future__ import annotations

import re
from copy import deepcopy
from typing import Any, Callable

from .errors import XaiopSyntaxError
from .label_escape import decode_wire_label
from .line_intercept import classify_line
from .parse import LiveParser, parse_value

BYTE_MODE = {"WALK": "walk", "ADDRESSABLE": "addressable"}
SINK_MODE = {"APPEND": "append", "REPLACE": "replace", "CLONE": "clone"}
_ADDRESS_HEADS = set("=@!?&")
# `+ ~ ^ % '` join the line-start set. A colon on that line is still content.
_DEFERRED_HEADS = frozenset("+~^%'")
_WS = re.compile(r"\s")
# Stop at the nearest delimiter. A newline search that runs to EOL, then a
# second search for "\", repeats the tail once per Content escape.
_VALUE_STOP = re.compile(r"[\n\r\\]")
_KEY_STOP = re.compile(r"[\n\r:]")
_BREAK_STOP = re.compile(r"[\n\r]")
_ESCAPE_RUN = re.compile(r"(?:\\[nr\\])+")
_ESCAPE_DECODE = str.maketrans({"n": "\n", "r": "\r"})

# None keeps. DROP drops. A str rewrites. decide_structure / decide_guess
# are only meaningful when when == "error".
class _Preset:
    def __init__(self, name: str) -> None:
        self.preset = name


DROP = object()
_DECIDE_STRUCTURE = _Preset("structure")
_DECIDE_GUESS = _Preset("guess")


def decide_structure(ctx: dict[str, Any] | None) -> Any:
    if not ctx or ctx.get("when") != "error":
        return None
    return _DECIDE_STRUCTURE


def decide_guess(ctx: dict[str, Any] | None) -> Any:
    if not ctx or ctx.get("when") != "error":
        return None
    return _DECIDE_GUESS


def _escape_content(text: str) -> str:
    return text.replace("\\", "\\\\").replace("\n", "\\n").replace("\r", "\\r")


class XaiopByteError(Exception):
    def __init__(self, message: str, *, code: str = "syntax", line: int | None = None) -> None:
        super().__init__(f"line {line}: {message}" if line is not None else message)
        self.code = code
        self.line = line


def _line_shape(line: str) -> str:
    if line == ".":
        return "phase"
    if line == "<":
        return "exit"
    if line.startswith("<"):
        return "popEnter"
    if line == "-" or line.startswith(">"):
        return "enter"
    return "other"


def _is_content_line(line: str) -> bool:
    if not line:
        return False
    head = line[0]
    if _deferred_op_head(head):
        return ":" in line
    if _operator_head(head):
        return False
    return ":" in line


def _sanitize_name(name: str) -> str:
    cleaned = re.sub(r"[\s:>@&]", "", name)
    cleaned = re.sub(r"^[=.!?#+-]+", "", cleaned)
    return cleaned or "_"


def _unescape_loose(value: str) -> str:
    out = []
    i = 0
    while i < len(value):
        if value[i] != "\\":
            out.append(value[i])
            i += 1
            continue
        nxt = value[i + 1] if i + 1 < len(value) else None
        if nxt == "n":
            out.append("\n")
        elif nxt == "r":
            out.append("\r")
        elif nxt == "\\":
            out.append("\\")
        elif nxt is None:
            break
        else:
            out.append(nxt)
        i += 2
    return "".join(out)


def _display_text(raw_value: str) -> str:
    i = 0
    if raw_value.startswith(" "):
        while i < len(raw_value) and raw_value[i] == " ":
            i += 1
    return _unescape_loose(raw_value[i:])


def _relax_escapes(line: str) -> str:
    colon = line.find(":")
    if colon < 0:
        return _bare_as_content(line, "object")
    key = line[:colon]
    raw = line[colon + 1 :].removesuffix("\\") if line[colon + 1 :].endswith("\\") else line[colon + 1 :]
    return f"{key}: {_unescape_loose(raw)}"


def _bare_as_content(line: str, kind: str) -> str:
    if kind == "array":
        return f": {line}"
    return f"{_sanitize_name(line)}: {line}"


def _sanitize_operator(line: str) -> str:
    collapsed = re.sub(r">{2,}", ">", line)
    if collapsed.startswith("<"):
        return "<" + _sanitize_name(collapsed[1:])
    array = collapsed.startswith(">") and collapsed.endswith("-") and len(collapsed) > 2
    body = collapsed[1:] if collapsed[:1] in "><" else collapsed
    if array:
        body = body[:-1]
    parts = [part for part in (_sanitize_name(p) for p in body.split(">")) if part]
    if not parts:
        return ">_-" if array else ">_"
    if array and len(parts) == 1:
        return f">{parts[0]}-"
    return ">" + ">".join(parts)


def _enter_chain(line: str) -> list[str]:
    rest = line[1:]
    colon = rest.find(":")
    if colon >= 0:
        rest = rest[:colon]
    parts = [part for part in (_sanitize_name(p) for p in rest.split(">")) if part]
    if not parts:
        return [">_"]
    return [f">{part}" for part in parts]


def _question_lines(line: str, length: int) -> list[str]:
    rest = line[1:]
    if rest.isdigit():
        idx = int(rest)
        have = 0 if length < 0 else length
        extra = max(1, idx - have + 1)
        out: list[str] = []
        for i in range(extra):
            if i:
                out.append("<")
            out.append(">")
        return out
    colon = rest.find(":")
    if colon > 0:
        return [">", rest]
    return [">"]


def _guess_lines(line: str, message: str, kind: str, length: int, code: str) -> list[str]:
    msg = message or ""
    if code == "address-operator":
        return _enter_chain(line)
    if "empty line" in msg:
        return []
    if "unknown Content escape" in msg or "incomplete Content escape" in msg:
        return [_relax_escapes(line)]
    if "Bare Label" in msg or "unknown line form" in msg:
        return [_bare_as_content(line, kind)]
    if "invalid label name" in msg or "same-symbol stacking" in msg:
        return [_sanitize_operator(line)]
    if "< at Root" in msg:
        return []
    if "bare > after fragment" in msg:
        return []
    if "bare - cannot open root array" in msg:
        return [">_-"]
    if "while Cursor is inside an array" in msg:
        return ["<", line]
    if "not valid on a scalar" in msg or "Content is not valid on a scalar" in msg:
        return ["<", ">", line]
    if "only valid at array level" in msg:
        raw = line[line.find(":") + 1 :]
        return [">_-", f":{raw}"]
    if "requires an array" in msg:
        return [">_-", *_question_lines(line, 0)]
    if "matched no array" in msg or "out of range" in msg:
        return _question_lines(line, length)
    if (
        "not found" in msg
        or "no match" in msg
        or "before any tree" in msg
        or "empty = path" in msg
        or ("invalid" in msg and "path" in msg)
        or "address-operator" in msg
    ):
        if "empty = path" in msg or "empty ? selector" in msg:
            return []
        if line.startswith("&"):
            return []
        if line.startswith("?"):
            return _question_lines(line, length)
        return _enter_chain(line)
    if "bare &" in msg or "&path" in msg or "cannot delete" in msg or "deletes the current" in msg:
        return []
    if "broadcast mode is active" in msg:
        return [".", line]
    if line.startswith(">"):
        return [_sanitize_operator(line)]
    if line == "-":
        return [">_-"]
    if line.startswith("<"):
        return []
    if line == ".":
        return ["."]
    return [_bare_as_content(line, kind)]


def _complete_prefix(data: bytes) -> int:
    n = len(data)
    i = n - 1
    cont = 0
    while i >= 0 and cont < 3 and (data[i] & 0xC0) == 0x80:
        cont += 1
        i -= 1
    if i < 0:
        return n
    lead = data[i]
    if (lead & 0xE0) == 0xC0:
        need = 2
    elif (lead & 0xF0) == 0xE0:
        need = 3
    elif (lead & 0xF8) == 0xF0:
        need = 4
    else:
        return n
    return i if n - i < need else n


def _incomplete_tail(data: bytes) -> bool:
    return bool(data) and _complete_prefix(data) < len(data)


def _strip_line_prefix(message: str) -> str:
    text = str(message)
    if text.startswith("line ") and ": " in text:
        head, rest = text.split(": ", 1)
        if head[5:].isdigit():
            return rest
    return text


def _operator_head(ch: str) -> bool:
    return ch in "><=!&#.-@?"


def _deferred_op_head(ch: str) -> bool:
    return ch in _DEFERRED_HEADS


def _line_start_byte(ch: str) -> bool:
    return _operator_head(ch) or _deferred_op_head(ch)


def _control_line(line: str) -> bool:
    return len(line) >= 2 and line[0] == "#" and line[1] == "!"


def _assert_name(name: str, symbol_keys: bool, line: int) -> None:
    if not name or _WS.search(name) or ":" in name:
        raise XaiopSyntaxError(f"invalid label name: {name!r}", line=line)
    if not symbol_keys and ("@" in name or "&" in name):
        raise XaiopSyntaxError(f"invalid label name: {name!r}", line=line)


def _obj() -> dict[str, Any]:
    return {"t": "object", "c": {}}


def _arr() -> dict[str, Any]:
    return {"t": "array", "a": []}


def _scalar() -> dict[str, Any]:
    return {"t": "scalar"}


class _Walk:
    def __init__(self, symbol_keys: bool) -> None:
        self.symbol_keys = symbol_keys
        self.doc_kind = "none"
        self.root: dict[str, Any] | None = None
        self.stack: list[dict[str, Any]] = []

    def path(self) -> list[Any]:
        segs: list[Any] = []
        for fr in self.stack:
            if fr["key"] is not None:
                segs.append(fr["key"])
            if fr["index"] is not None:
                segs.append(fr["index"])
        return segs

    def infos(self) -> list[dict[str, Any]]:
        if not self.stack:
            return [{"path": [], "kind": "none", "length": -1}]
        top = self.stack[-1]
        kind = top["node"]["t"]
        if self.doc_kind == "fragment" and len(self.stack) == 1:
            kind = "fragment"
        length = len(top["node"]["a"]) if top["node"]["t"] == "array" else -1
        return [{"path": self.path(), "kind": kind, "length": length}]

    def _current(self, line: int) -> dict[str, Any]:
        if not self.stack:
            raise XaiopSyntaxError("Cursor is at Root with no container", line=line)
        return self.stack[-1]

    def ensure_fragment(self, _line: int) -> None:
        if self.doc_kind in ("object", "array"):
            return
        if self.doc_kind != "fragment":
            self.doc_kind = "fragment"
            self.root = _obj()
            self.stack = [{"node": self.root, "key": None, "index": None}]
        if not self.stack:
            self.stack = [{"node": self.root, "key": None, "index": None}]

    def pop_only(self, line: int) -> None:
        if len(self.stack) <= 1:
            raise XaiopSyntaxError("< at Root is illegal", line=line)
        self.stack.pop()

    def reset_to_root(self) -> None:
        if self.doc_kind == "none":
            self.stack = []
            return
        self.stack = [{"node": self.root, "key": None, "index": None}]

    def create_anon_object(self, line: int) -> None:
        if self.doc_kind == "none":
            self.root = _obj()
            self.doc_kind = "object"
            self.stack = [{"node": self.root, "key": None, "index": None}]
            return
        if self.doc_kind == "fragment":
            raise XaiopSyntaxError(
                "bare > after fragment bindings: declare anonymous root first with a leading >, or stay in fragment with >name",
                line=line,
            )
        cur = self._current(line)
        if cur["node"]["t"] == "array":
            idx = len(cur["node"]["a"])
            child = _obj()
            cur["node"]["a"].append(child)
            self.stack.append({"node": child, "key": None, "index": idx})
            return
        if cur["node"]["t"] == "object":
            return
        raise XaiopSyntaxError(
            "bare > creates an array element or root object; unexpected Cursor kind",
            line=line,
        )

    def create_anon_array(self, line: int) -> None:
        if self.doc_kind == "none":
            self.root = _arr()
            self.doc_kind = "array"
            self.stack = [{"node": self.root, "key": None, "index": None}]
            return
        if self.doc_kind == "fragment":
            raise XaiopSyntaxError(
                "bare - cannot open root array after fragment mode began; start the Stream with -",
                line=line,
            )
        cur = self._current(line)
        if cur["node"]["t"] == "array":
            idx = len(cur["node"]["a"])
            child = _arr()
            cur["node"]["a"].append(child)
            self.stack.append({"node": child, "key": None, "index": idx})
            return
        raise XaiopSyntaxError(
            "bare - opens a nested array element or root array; for a named array use >name-",
            line=line,
        )

    def create_named_object(self, name: str, line: int) -> None:
        if self.doc_kind == "none" or (self.doc_kind == "fragment" and not self.stack):
            self.ensure_fragment(line)
        cur = self._current(line)
        if cur["node"]["t"] == "array":
            raise XaiopSyntaxError(
                f">name while Cursor is inside an array (use < to leave array first): >{name}",
                line=line,
            )
        existing = cur["node"]["c"].get(name)
        if existing and existing["t"] == "object":
            self.stack.append({"node": existing, "key": name, "index": None})
            return
        nxt = _obj()
        cur["node"]["c"][name] = nxt
        self.stack.append({"node": nxt, "key": name, "index": None})

    def create_named_array(self, name: str, line: int) -> None:
        if self.doc_kind == "none":
            self.ensure_fragment(line)
        cur = self._current(line)
        if cur["node"]["t"] == "array":
            raise XaiopSyntaxError(
                f">name- while Cursor is inside an array (use < to leave first): >{name}-",
                line=line,
            )
        existing = cur["node"]["c"].get(name)
        if existing and existing["t"] == "array":
            self.stack.append({"node": existing, "key": name, "index": None})
            return
        nxt = _arr()
        cur["node"]["c"][name] = nxt
        self.stack.append({"node": nxt, "key": name, "index": None})

    def apply_content(self, key: str, line: int) -> None:
        if self.doc_kind == "none":
            self.ensure_fragment(line)
        cur = self._current(line)
        if cur["node"]["t"] == "scalar":
            raise XaiopSyntaxError(
                "Content is not valid on a scalar array element (use & to delete or . to reset)",
                line=line,
            )
        if cur["node"]["t"] == "array":
            cur["node"]["a"].append(_scalar())
            return
        if key == "":
            raise XaiopSyntaxError(
                ":value scalar Content is only valid at array level",
                line=line,
            )
        cur["node"]["c"][key] = _scalar()

    def apply_structure(self, line: str, line_no: int) -> None:
        if not line:
            raise XaiopSyntaxError("empty line is a Content syntax error", line=line_no)
        head = line[0]
        if not _operator_head(head):
            raise XaiopSyntaxError(
                f"Bare Label or unknown line form: {line!r}",
                line=line_no,
            )
        if head == "#":
            return
        if line == ".":
            self.reset_to_root()
            return
        if line == "<":
            self.pop_only(line_no)
            return
        if head == "<" and len(line) > 1:
            name = decode_wire_label(line[1:], self.symbol_keys)
            _assert_name(name, self.symbol_keys, line_no)
            self.pop_only(line_no)
            self.create_named_object(name, line_no)
            return
        if head in _ADDRESS_HEADS:
            raise XaiopByteError(
                f"walk mode rejects {head}",
                code="address-operator",
                line=line_no,
            )
        if line == ">":
            self.create_anon_object(line_no)
            return
        if line == "-":
            self.create_anon_array(line_no)
            return
        if head == ">" and len(line) > 2 and line.endswith("-"):
            name = decode_wire_label(line[1:-1], self.symbol_keys)
            _assert_name(name, self.symbol_keys, line_no)
            self.create_named_array(name, line_no)
            return
        if head == ">" and len(line) > 1:
            if ">>" in line:
                raise XaiopSyntaxError("same-symbol stacking >> is forbidden", line=line_no)
            name = line[1:]
            if ">" in name:
                parts = [decode_wire_label(p, self.symbol_keys) for p in name.split(">")]
                for part in parts:
                    _assert_name(part, self.symbol_keys, line_no)
                for part in parts:
                    self.create_named_object(part, line_no)
                return
            logical = decode_wire_label(name, self.symbol_keys)
            _assert_name(logical, self.symbol_keys, line_no)
            self.create_named_object(logical, line_no)
            return
        raise XaiopSyntaxError(f"Bare Label or unknown line form: {line!r}", line=line_no)


def _positive_limit(value: Any) -> int:
    if isinstance(value, bool) or not isinstance(value, (int, float)):
        return 0
    if value <= 0:
        return 0
    return int(value)


def _content_chars(value: Any, raw: str) -> int:
    if isinstance(value, str):
        return len(value)
    return len(raw)


class XaiopByteParser:
    def __init__(
        self,
        *,
        mode: str = "walk",
        symbol_keys: bool = False,
        demux_control: bool = False,
        recover: str = "off",
        retain_events: bool = False,
        line_limit: int = 0,
        tree_limit: int = 0,
        on_limit: Callable[..., Any] | list[Any] | None = None,
    ) -> None:
        self.mode = "addressable" if mode == "addressable" else "walk"
        self.symbol_keys = symbol_keys
        self.demux_control = demux_control
        self.recover = recover if recover in ("structure", "guess") else "off"
        self.events: list[dict[str, Any]] = []
        self.completed = 0
        self.failed = False
        self.finished = False
        self.state = "line"
        self.line_parts: list[str] = []
        self.pending_parts: list[str] = []
        self.hold_slash = False
        self.skip_lf = False
        self.pending_empty = False
        self.skip_depth = 0
        self.poison = False
        self.open: dict[str, Any] | None = None
        self.expect_body = False
        self.control_header: str | None = None
        self.partial = bytearray()
        self.bom = bytearray()
        self.bom_done = False
        self.walk = _Walk(symbol_keys)
        self._deciders: list[Callable[..., Any]] = []
        self._text_pieces: list[str | None] = []
        self._text_touched = False
        self._wire: list[str] = []
        self._retain_wire = False
        self._skip_rest = False
        self._in_decide = False
        self.retain_events = bool(retain_events)
        self._watches: list[list[Any]] | None = None
        self._force_all = False
        self._omit_depth = 0
        self._line_len = 0
        self._tree_len = 0
        self._tree_at: dict[tuple, int] = {}
        self._line_limit = _positive_limit(line_limit)
        self._tree_limit = _positive_limit(tree_limit)
        self._limit_hooks: list[Callable[..., Any]] = []
        self._line_armed = True
        self._tree_armed = True
        self._in_limit = False
        self._notice_paths: list[list[Any]] = []
        if on_limit:
            init = on_limit if isinstance(on_limit, list) else [on_limit]
            self._limit_hooks = [fn for fn in init if callable(fn)]
        self.live = (
            LiveParser({"symbolKeys": True})
            if self.mode == "addressable" and symbol_keys
            else LiveParser()
            if self.mode == "addressable"
            else None
        )

    def on_decide(self, fn: Callable[..., Any]) -> XaiopByteParser:
        if not callable(fn):
            raise TypeError("on_decide requires a function")
        self._deciders.append(fn)
        return self

    def clear_decide(self) -> XaiopByteParser:
        self._deciders = []
        return self

    def retain_wire(self) -> XaiopByteParser:
        self._retain_wire = True
        return self

    def take_wire(self) -> str:
        if not self._wire:
            return ""
        out = "\n".join(self._wire) + "\n"
        self._wire = []
        return out

    def retain_events_log(self) -> XaiopByteParser:
        self.retain_events = True
        return self

    def watch(self, path: list[Any]) -> XaiopByteParser:
        if self._force_all:
            return self
        if not isinstance(path, list):
            raise TypeError("watch path must be a segment list")
        if self._watches is None:
            self._watches = []
        self._watches.append(list(path))
        return self

    def line_limit(self, limit: int) -> XaiopByteParser:
        self._line_limit = _positive_limit(limit)
        self._note_limit("line")
        return self

    def tree_limit(self, limit: int) -> XaiopByteParser:
        self._tree_limit = _positive_limit(limit)
        self._note_limit("tree")
        return self

    def on_limit(self, fn: Callable[..., Any]) -> XaiopByteParser:
        if not callable(fn):
            raise TypeError("on_limit requires a function")
        self._limit_hooks.append(fn)
        self._note_limit("line")
        self._note_limit("tree")
        return self

    def clear_limit(self) -> XaiopByteParser:
        self._line_limit = 0
        self._tree_limit = 0
        self._limit_hooks = []
        self._line_armed = True
        self._tree_armed = True
        return self

    def _account_tree(self, path: list[Any] | None, size: int) -> None:
        if self.mode != "addressable":
            return
        if path is not None:
            key = tuple(path)
            prev = self._tree_at.get(key, 0)
            self._tree_at[key] = size
            self._tree_len += size - prev
            self._notice_paths = [list(path)]
        else:
            self._tree_len += size
            self._notice_paths = self._cursor_paths()
        self._note_limit("tree")

    def _cursor_paths(self) -> list[list[Any]]:
        if self.live is not None:
            return [list(info["path"]) for info in self.live.cursor_infos()]
        return [self.walk.path()]

    def _note_limit(self, kind: str) -> None:
        if self._in_limit:
            return
        limit = self._line_limit if kind == "line" else self._tree_limit
        length = self._line_len if kind == "line" else self._tree_len
        if limit <= 0 or not self._limit_hooks:
            return
        if length < limit:
            if kind == "line":
                self._line_armed = True
            else:
                self._tree_armed = True
            return
        armed = self._line_armed if kind == "line" else self._tree_armed
        if not armed:
            return
        if kind == "line":
            self._line_armed = False
        else:
            self._tree_armed = False
        if kind == "line" and self.open:
            paths = [list(p) for p in self.open["paths"]]
        elif kind == "line":
            paths = self._cursor_paths()
        else:
            paths = [list(p) for p in self._notice_paths]
        notice = {"kind": kind, "length": length, "limit": limit, "paths": paths}
        self._in_limit = True
        try:
            hooks = list(self._limit_hooks)
            for fn in hooks:
                fn(notice)
        finally:
            self._in_limit = False
            now = self._line_len if kind == "line" else self._tree_len
            lim = self._line_limit if kind == "line" else self._tree_limit
            if now < lim:
                if kind == "line":
                    self._line_armed = True
                else:
                    self._tree_armed = True

    def watch_all(self) -> XaiopByteParser:
        self._force_all = True
        self._watches = None
        self._omit_depth = 0
        return self

    def push(self, chunk: str | bytes | bytearray) -> list[dict[str, Any]]:
        self._guard()
        start = len(self.events)
        try:
            self._ingest(_to_bytes(chunk), False)
            self._flush_text()
            return self._batch(start)
        except Exception:
            self._batch(start)
            raise

    def finish(self) -> list[dict[str, Any]]:
        self._guard()
        start = len(self.events)
        try:
            return self._finish_from(start)
        except Exception:
            self._batch(start)
            raise

    def _finish_from(self, start: int) -> list[dict[str, Any]]:
        self._ingest(b"", True)
        if self.hold_slash:
            if self.recover == "off":
                self._flush_text()
                self._fail("syntax", "incomplete Content escape (trailing backslash)")
            self.hold_slash = False
        if self.state != "line":
            self._end_line()
        elif self.expect_body:
            self._emit({"type": "control", "header": self.control_header, "body": ""})
            self.expect_body = False
            self.control_header = None
            self.completed += 1
        self.pending_empty = False
        self._flush_text()
        self.finished = True
        return self._batch(start)

    def _batch(self, start: int) -> list[dict[str, Any]]:
        batch = self.events[start:]
        if not self.retain_events:
            del self.events[start:]
        return batch

    def value(self) -> Any:
        if self.mode != "addressable" or self.live is None:
            raise XaiopByteError("walk mode does not materialize a tree", code="no-tree")
        return self.live.value()

    def _guard(self) -> None:
        if self.failed:
            raise XaiopByteError(
                "byte parser is closed after an error",
                code="closed",
                line=self.completed + 1,
            )
        if self.finished:
            raise XaiopByteError(
                "byte parser is finished",
                code="closed",
                line=self.completed + 1,
            )

    def _ingest(self, data: bytes, final: bool) -> None:
        if not self.bom_done:
            data = self._consume_bom(data, final)
            if not self.bom_done:
                return
        text = self._utf8(data, final)
        if text:
            self._scan(text)

    def _consume_bom(self, data: bytes, final: bool) -> bytes:
        allb = bytes(self.bom) + data
        self.bom.clear()
        bom = b"\xef\xbb\xbf"
        if not final and len(allb) < 3 and allb == bom[: len(allb)]:
            self.bom.extend(allb)
            return b""
        self.bom_done = True
        return allb[3:] if allb.startswith(bom) else allb

    def _utf8(self, data: bytes, final: bool) -> str:
        if self.partial:
            data = bytes(self.partial) + data
            self.partial.clear()
        if not data:
            return ""
        end = len(data) if final else _complete_prefix(data)
        if end < len(data):
            self.partial.extend(data[end:])
            data = data[:end]
        if not data:
            return ""
        try:
            return data.decode("utf-8", errors="replace" if self.recover == "guess" else "strict")
        except UnicodeDecodeError:
            self._fail(
                "utf8",
                "truncated UTF-8" if final and _incomplete_tail(data) else "invalid UTF-8",
                "",
                None,
                False,
            )
            return ""

    def _scan(self, text: str) -> None:
        n = len(text)
        i = 0
        while i < n:
            if self.skip_lf:
                self.skip_lf = False
                if text[i] == "\n":
                    i += 1
                    continue
            if self._skip_rest:
                i = self._burn_line(text, i)
                continue
            if self.hold_slash or self.state == "line":
                i = self._one(text, i)
                continue
            if self.state == "gap":
                i = self._scan_gap(text, i)
                continue
            i = self._scan_run(text, i, self.state == "value", self.state == "key")

    def _one(self, text: str, i: int) -> int:
        ch = text[i]
        if 0xD800 <= ord(ch) <= 0xDBFF and i + 1 < len(text):
            ch = text[i : i + 2]
        self._char(ch)
        return i + len(ch)

    def _scan_run(self, text: str, i: int, is_value: bool, stop_colon: bool) -> int:
        n = len(text)
        while True:
            if is_value:
                pattern = _VALUE_STOP
            elif stop_colon:
                pattern = _KEY_STOP
            else:
                pattern = _BREAK_STOP
            found = pattern.search(text, i)
            end = n if found is None else found.start()
            if end > i:
                slice_ = text[i:end]
                if is_value:
                    self._append_value(slice_)
                else:
                    self._append_line(slice_)
            if end >= n:
                return n
            if is_value and text[end] == "\\":
                run = _ESCAPE_RUN.match(text, end)
                if run is not None:
                    raw = run.group()
                    self._append_line(raw)
                    self._append_pending(raw[1::2].translate(_ESCAPE_DECODE))
                    i = run.end()
                    if i < n:
                        continue
                    return i
            return self._one(text, end)

    def _scan_gap(self, text: str, i: int) -> int:
        n = len(text)
        start = i
        while i < n and text[i] == " ":
            i += 1
        if i > start:
            self._append_line(text[start:i])
        if i >= n:
            return i
        if text[i] in "\n\r":
            return self._one(text, i)
        self.state = "value"
        return self._scan_run(text, i, True, False)

    def _set_line(self, text: str) -> None:
        self.line_parts = [text] if text else []

    def _append_line(self, text: str) -> None:
        if text:
            self.line_parts.append(text)

    def _append_pending(self, text: str) -> None:
        if not text:
            return
        self.pending_parts.append(text)
        self._line_len += len(text)
        self._note_limit("line")

    def _append_value(self, text: str) -> None:
        self.line_parts.append(text)
        self.pending_parts.append(text)
        if text:
            self._line_len += len(text)
            self._note_limit("line")

    def _line_string(self) -> str:
        parts = self.line_parts
        if len(parts) <= 1:
            return parts[0] if parts else ""
        joined = "".join(parts)
        self.line_parts = [joined]
        return joined

    def _take_pending(self) -> str:
        parts = self.pending_parts
        self.pending_parts = []
        if not parts:
            return ""
        if len(parts) == 1:
            return parts[0]
        return "".join(parts)

    def _char(self, ch: str) -> None:
        if self.skip_lf:
            self.skip_lf = False
            if ch == "\n":
                return
        eol = ch == "\n" or ch == "\r"
        if self.state == "line":
            if eol:
                if ch == "\r":
                    self.skip_lf = True
                self.pending_empty = True
                return
            if self.pending_empty:
                if self.skip_depth > 0:
                    self.pending_empty = False
                elif self.recover == "off":
                    self.pending_empty = False
                    self._fail("syntax", "empty line is a Content syntax error", "", None, False)
                else:
                    self.pending_empty = False
                    self._note("drop")
                    self.completed += 1
            if self.mode == "walk" and ch in _ADDRESS_HEADS and self.recover == "off":
                self._set_line(ch)
                if self._fail("address-operator", f"walk mode rejects {ch}", ch, None, False):
                    return
            self._set_line(ch)
            if ch == ":":
                self._open_content()
                self.state = "gap"
                return
            if _deferred_op_head(ch):
                # Same key/colon scan as 0.7 so `+2:x` and `'k:v` stay content events.
                self.state = "key"
                return
            self.state = "struct" if _line_start_byte(ch) else "key"
            return
        if eol:
            if ch == "\r":
                self.skip_lf = True
            self._end_line()
            return
        if self.state == "struct":
            self._append_line(ch)
            return
        if self.state == "key":
            if ch == ":":
                self._append_line(ch)
                self._open_content()
                self.state = "gap"
                return
            self._append_line(ch)
            return
        if self.state == "gap":
            if ch == " ":
                self._append_line(ch)
                return
            self.state = "value"
            self._value_char(ch)
            return
        self._value_char(ch)

    def _open_content(self) -> None:
        if self.skip_depth > 0:
            return
        line = self._line_string()
        colon = line.rfind(":")
        wire_key = line[:colon]
        key = decode_wire_label(wire_key, self.symbol_keys)
        infos = self.live.cursor_infos() if self.mode == "addressable" else self.walk.infos()
        if key == "" and any(info["kind"] != "array" for info in infos):
            if self.recover == "structure":
                self.poison = True
                return
            if self.recover != "guess":
                if self._fail(
                    "syntax",
                    ":value scalar Content is only valid at array level",
                    line,
                    None,
                    True,
                ):
                    return
        self._text_pieces = []
        self._text_touched = False
        paths = []
        for info in infos:
            if info["kind"] == "array":
                path = list(info["path"]) + [info["length"]]
                if key != "":
                    path.append(key)
            else:
                path = list(info["path"]) + [key]
            paths.append(path)
        silent = self._watching() and (self._omit_depth > 0 or not any(self._keeps(p) for p in paths))
        self.open = {"key": key, "paths": paths, "silent": silent}
        self.pending_parts = []
        self.hold_slash = False
        if not silent:
            self._emit({"type": "content-open", "key": key, "paths": paths})

    def _value_char(self, ch: str) -> None:
        if self.hold_slash:
            self.hold_slash = False
            self._append_line(ch)
            if ch == "n":
                self._append_pending("\n")
            elif ch == "r":
                self._append_pending("\r")
            elif ch == "\\":
                self._append_pending("\\")
            elif self.recover == "off":
                self._flush_text()
                self._fail(
                    "syntax",
                    f"unknown Content escape \\{ch}",
                    self._line_string(),
                    self.open,
                    True,
                )
                return
            else:
                self._append_pending(ch)
            return
        if ch == "\\":
            self.hold_slash = True
            self._append_line(ch)
            return
        self._append_line(ch)
        self._append_pending(ch)

    def _flush_text(self) -> None:
        if not self.open or not self.pending_parts:
            return
        if self.open.get("silent"):
            self._take_pending()
            return
        text = self._take_pending()
        if self._deciders:
            verdict = self._call_decide(
                {
                    "when": "text",
                    "key": self.open["key"],
                    "paths": [list(p) for p in self.open["paths"]],
                    "text": text,
                }
            )
            if verdict is DROP:
                self._text_touched = True
                self._text_pieces.append(None)
                return
            if isinstance(verdict, str) and verdict != text:
                text = verdict
                self._text_touched = True
            self._text_pieces.append(text)
        if text:
            self._emit(
                {
                    "type": "content-text",
                    "key": self.open["key"],
                    "paths": self.open["paths"],
                    "text": text,
                }
            )

    def _end_line(self) -> None:
        if self.hold_slash:
            if self.recover == "off":
                self._flush_text()
                if self._fail(
                    "syntax",
                    "incomplete Content escape (trailing backslash)",
                    self._line_string(),
                    self.open,
                    False,
                ):
                    return
            self.hold_slash = False
        self._flush_text()
        self._line_len = 0
        self._line_armed = True
        line = self._line_string()
        self.line_parts = []
        opened = self.open
        self.open = None
        self.pending_parts = []
        self.state = "line"
        if self._deciders and self.skip_depth == 0 and not self.poison:
            verdict = self._call_decide({"when": "line", "raw": line, "view": classify_line(line)})
            if verdict is DROP:
                self._cancel(opened)
                self._clear_text()
                self.completed += 1
                return
            if isinstance(verdict, str):
                line = verdict
                self._clear_text()
                if not (opened and _is_content_line(line)):
                    self._cancel(opened)
                    opened = None
        if self.skip_depth > 0:
            self._skip_line(line, opened)
            return
        if self.poison:
            self.poison = False
            self._cancel(opened)
            self._note("drop")
            self.completed += 1
            return
        try:
            self._drive(line, opened)
        except (XaiopByteError, XaiopSyntaxError) as err:
            self._clear_text()
            if self._deciders:
                code = err.code if isinstance(err, XaiopByteError) else "syntax"
                if self._offer_error(code, _strip_line_prefix(str(err)), line, opened, False):
                    return
            if self.recover != "off":
                self._on_line_error(line, opened, err)
                return
            if isinstance(err, XaiopByteError):
                if not self.failed:
                    self.failed = True
                    self._emit({"type": "error", "code": err.code, "line": err.line})
                raise
            if self._fail("syntax", _strip_line_prefix(str(err)), line, opened, False):
                return

    def _drive(self, line: str, opened: dict[str, Any] | None) -> None:
        line_no = self.completed + 1
        if self.expect_body:
            if self._retain_wire:
                self._wire.append(line)
            self._emit({"type": "control", "header": self.control_header, "body": line})
            self.expect_body = False
            self.control_header = None
            self.completed += 1
            return
        if line == "":
            if self.recover == "off":
                if self._fail("syntax", "empty line is a Content syntax error", "", opened, False):
                    return
            self._note("drop")
            self.completed += 1
            return
        if self.demux_control and _control_line(line):
            if self._retain_wire:
                self._wire.append(line)
            self.expect_body = True
            self.control_header = line
            self.completed += 1
            return
        if opened or _is_content_line(line):
            colon = line.find(":")
            raw_value = "" if colon < 0 else line[colon + 1 :]
            key = opened["key"] if opened else decode_wire_label(line[:colon], self.symbol_keys)
            value = parse_value(raw_value, line_no=line_no)
            feed = line
            if self._text_touched:
                decoded = "".join(part for part in self._text_pieces if part is not None)
                escaped = _escape_content(decoded)
                value = parse_value(escaped, line_no=line_no)
                head = (":" if key == "" else f"{key}:") if colon < 0 else line[: colon + 1]
                feed = head + escaped
            self._clear_text()
            paths = opened["paths"] if opened else self._paths_for(key)
            if self._watching() and not self._content_watched(paths, line):
                self.walk.apply_content(key, line_no)
                self.completed += 1
                return
            if self.mode == "addressable":
                assert self.live is not None
                if self._watching():
                    self.walk.apply_content(key, line_no)
                self.live.feed_line(feed)
                self._account_tree(paths[0] if paths else None, _content_chars(value, raw_value) + (len(key) if key else 0))
            else:
                self.walk.apply_content(key, line_no)
            if not opened:
                self._emit({"type": "content-open", "key": key, "paths": paths})
                text = _display_text(raw_value)
                if text:
                    self._emit({"type": "content-text", "key": key, "paths": paths, "text": text})
            self._emit({"type": "content-commit", "key": key, "paths": paths, "value": value})
            self._remember(feed)
            self.completed += 1
            return
        self._clear_text()
        if self._watching() and not self._structure_watched(line, line_no):
            self.completed += 1
            return
        if self.mode == "addressable":
            assert self.live is not None
            if self._watching():
                self.walk.apply_structure(line, line_no)
            self.live.feed_line(line)
            if line != ".":
                self._account_tree(None, len(line))
        else:
            self.walk.apply_structure(line, line_no)
        self._emit_structure(line)
        self._remember(line)
        self.completed += 1

    def _emit_structure(self, line: str) -> None:
        view = classify_line(line)
        if self.mode == "addressable":
            assert self.live is not None
            cursors = [list(info["path"]) for info in self.live.cursor_infos()]
        else:
            cursors = [self.walk.path()]
        self._emit(
            {
                "type": "structure",
                "kind": view.kind,
                "raw": line,
                "name": view.name,
                "arg": view.path,
                "annotation": view.annotation_text,
                "cursors": cursors,
            }
        )

    def _paths_for(self, key: str) -> list[list[Any]]:
        infos = self.live.cursor_infos() if self.mode == "addressable" else self.walk.infos()
        paths = []
        for info in infos:
            if info["kind"] == "array":
                path = list(info["path"]) + [info["length"]]
                if key != "":
                    path.append(key)
            else:
                path = list(info["path"]) + [key]
            paths.append(path)
        return paths

    def _cursor_sample(self) -> dict[str, Any]:
        infos = self.live.cursor_infos() if self.mode == "addressable" else self.walk.infos()
        info = infos[0] if infos else {"kind": "none", "length": -1}
        return {"kind": info["kind"], "length": info["length"], "broadcast": len(infos) > 1}

    def _skip_line(self, line: str, opened: dict[str, Any] | None) -> None:
        self._cancel(opened)
        shape = _line_shape(line)
        if shape == "phase":
            self.skip_depth = 0
            self._drive(line, None)
            return
        if shape == "enter":
            self.skip_depth += 1
        elif shape == "exit":
            self.skip_depth -= 1
        if self.skip_depth < 0:
            self.skip_depth = 0
        self.completed += 1

    def _on_line_error(self, line: str, opened: dict[str, Any] | None, err: Exception) -> None:
        message = _strip_line_prefix(str(err))
        code = err.code if isinstance(err, XaiopByteError) else "syntax"
        self._cancel(opened)
        if self.recover == "structure":
            shape = _line_shape(line)
            if shape in ("enter", "popEnter") and not self._cursor_sample()["broadcast"]:
                self._note("skip")
                self.skip_depth = 1
                self.completed += 1
                return
            self._note("drop")
            self.completed += 1
            return
        self._note("rewrite")
        self.completed += 1
        sample = self._cursor_sample()
        self._rewrite_all(_guess_lines(line, message, sample["kind"], sample["length"], code), 0)

    def _rewrite_all(self, lines: list[str], depth: int) -> None:
        for line in lines:
            try:
                self._drive(line, None)
            except (XaiopByteError, XaiopSyntaxError) as err:
                if depth >= 4:
                    self._note("drop")
                    self.completed += 1
                    continue
                sample = self._cursor_sample()
                code = err.code if isinstance(err, XaiopByteError) else "syntax"
                nxt = _guess_lines(line, _strip_line_prefix(str(err)), sample["kind"], sample["length"], code)
                if len(nxt) == 1 and nxt[0] == line:
                    self._note("drop")
                    self.completed += 1
                    continue
                self._note("rewrite")
                self.completed += 1
                self._rewrite_all(nxt, depth + 1)

    def _note(self, action: str) -> None:
        self._emit(
            {"type": "recover", "mode": self.recover, "action": action, "line": self.completed + 1}
        )

    def _cancel(self, opened: dict[str, Any] | None) -> None:
        if not opened:
            return
        self._emit({"type": "content-cancel", "key": opened["key"], "paths": opened["paths"]})

    def _fail(
        self,
        code: str,
        message: str,
        raw: str | None = "",
        opened: dict[str, Any] | None = None,
        mid_line: bool = False,
    ) -> bool:
        if self._offer_error(code, message, raw, opened, mid_line):
            return True
        line = self.completed + 1
        self.failed = True
        self._emit({"type": "error", "code": code, "line": line})
        raise XaiopByteError(message, code=code, line=line)

    def _offer_error(
        self,
        code: str,
        message: str,
        raw: str | None,
        opened: dict[str, Any] | None,
        mid_line: bool,
    ) -> bool:
        if not self._deciders or self._in_decide:
            return False
        self._in_decide = True
        try:
            verdict = self._call_decide(
                {
                    "when": "error",
                    "code": code,
                    "message": message,
                    "line": self.completed + 1,
                    "raw": "" if raw is None else raw,
                }
            )
            target = opened or self.open
            if verdict is DROP:
                self._cancel(target)
                self._reset_after_decide()
                self.completed += 1
                self._skip_rest = mid_line
                return True
            if isinstance(verdict, str):
                self._cancel(target)
                self._reset_after_decide()
                self._skip_rest = mid_line
                try:
                    self._drive(verdict, None)
                except (XaiopByteError, XaiopSyntaxError) as err:
                    msg = _strip_line_prefix(str(err))
                    line_no = self.completed + 1
                    self.failed = True
                    self._emit({"type": "error", "code": "syntax", "line": line_no})
                    raise XaiopByteError(msg, code="syntax", line=line_no) from err
                return True
            if isinstance(verdict, _Preset):
                prev = self.recover
                self.recover = verdict.preset
                err = XaiopByteError(message, code=code, line=self.completed + 1)
                self._on_line_error("" if raw is None else raw, target, err)
                self.recover = prev
                self._reset_after_decide()
                self._skip_rest = mid_line
                return True
            return False
        finally:
            self._in_decide = False

    def _reset_after_decide(self) -> None:
        self.line_parts = []
        self.pending_parts = []
        self._line_len = 0
        self._line_armed = True
        self.hold_slash = False
        self.open = None
        self.poison = False
        self.state = "line"
        self._clear_text()

    def _clear_text(self) -> None:
        self._text_pieces = []
        self._text_touched = False

    def _remember(self, line: str) -> None:
        if self._retain_wire:
            self._wire.append(line)

    def _watching(self) -> bool:
        return self._watches is not None and not self._force_all

    def _prefix(self, path: list[Any], sub: list[Any]) -> bool:
        if len(path) > len(sub):
            return False
        return all(a == b for a, b in zip(path, sub))

    def _keeps(self, path: list[Any]) -> bool:
        assert self._watches is not None
        return any(self._prefix(path, sub) or self._prefix(sub, path) for sub in self._watches)

    def _content_watched(self, paths: list[list[Any]], line: str) -> bool:
        if self._omit_depth > 0:
            self._bump_omit(line)
            return False
        return any(self._keeps(path) for path in paths)

    def _structure_watched(self, line: str, line_no: int) -> bool:
        if self._omit_depth > 0:
            self._bump_omit(line)
            self.walk.apply_structure(line, line_no)
            return False
        shape = _line_shape(line)
        if shape in ("phase", "exit", "popEnter"):
            return True
        nxt = self._predict_enter(line)
        if nxt is not None and not self._keeps(nxt):
            self._omit_depth = 1
            self.walk.apply_structure(line, line_no)
            return False
        return True

    def _bump_omit(self, line: str) -> None:
        shape = _line_shape(line)
        if shape == "phase":
            self._omit_depth = 0
            return
        if shape == "enter":
            self._omit_depth += 1
        elif shape in ("exit", "popEnter"):
            self._omit_depth -= 1
        if self._omit_depth < 0:
            self._omit_depth = 0

    def _predict_enter(self, line: str) -> list[Any] | None:
        info = self.walk.infos()[0]
        path = list(info["path"])
        if line in (">", "-"):
            if info["kind"] == "array":
                path.append(info["length"])
            return path
        if line.startswith(">"):
            name = line[1:]
            if name.endswith("-"):
                name = name[:-1]
            for part in name.split(">"):
                if part:
                    path.append(part)
            return path
        return path

    def _burn_line(self, text: str, i: int) -> int:
        n = len(text)
        while i < n:
            ch = text[i]
            i += 1
            if ch in "\n\r":
                if ch == "\r":
                    self.skip_lf = True
                self._skip_rest = False
                self.state = "line"
                break
        return i

    def _call_decide(self, detail: dict[str, Any]) -> Any:
        value = detail["text"] if detail["when"] == "text" else detail["raw"]
        changed = False
        for fn in self._deciders:
            if detail["when"] == "text":
                ctx = {
                    "when": "text",
                    "key": detail["key"],
                    "paths": detail["paths"],
                    "text": value,
                }
            elif detail["when"] == "line":
                ctx = {"when": "line", "raw": value, "view": classify_line(value)}
            else:
                ctx = {
                    "when": "error",
                    "code": detail["code"],
                    "message": detail["message"],
                    "line": detail["line"],
                    "raw": value,
                }
            verdict = fn(ctx)
            if verdict is DROP:
                return DROP
            if isinstance(verdict, _Preset):
                if detail["when"] != "error":
                    raise TypeError("decide_structure and decide_guess are only valid for an error")
                return verdict
            if isinstance(verdict, str):
                value = verdict
                changed = True
                continue
            if verdict is not None:
                raise TypeError("decide hook must return a string, DROP, or None")
        return value if changed else None

    def _emit(self, ev: dict[str, Any]) -> None:
        if "paths" in ev:
            ev["paths"] = [list(p) for p in ev["paths"]]
        if "cursors" in ev:
            ev["cursors"] = [list(p) for p in ev["cursors"]]
        self.events.append(ev)


def _to_bytes(chunk: str | bytes | bytearray) -> bytes:
    if isinstance(chunk, str):
        return chunk.encode("utf-8")
    if isinstance(chunk, (bytes, bytearray)):
        return bytes(chunk)
    raise TypeError("XaiopByteParser.push requires a string or bytes")


def _path_eq(a: list[Any], b: list[Any]) -> bool:
    return len(a) == len(b) and all(x == y for x, y in zip(a, b))


class XaiopSink:
    def __init__(
        self,
        *,
        mode: str = "walk",
        symbol_keys: bool = False,
        demux_control: bool = False,
        recover: str = "off",
    ) -> None:
        self.parser = XaiopByteParser(
            mode=mode,
            symbol_keys=symbol_keys,
            demux_control=demux_control,
            recover=recover,
        )
        self.subs: list[dict[str, Any]] = []
        self.event_listeners: list[Callable[..., None]] = []

    def on(
        self,
        path: list[Any],
        mode: str,
        *,
        on_text: Callable[..., None] | None = None,
        on_commit: Callable[..., None] | None = None,
        on_cancel: Callable[..., None] | None = None,
        on_recover: Callable[..., None] | None = None,
    ) -> XaiopSink:
        if not isinstance(path, list):
            raise TypeError("XaiopSink.on path must be a segment list")
        if mode not in ("append", "replace", "clone"):
            raise TypeError("XaiopSink.on mode must be append, replace, or clone")
        self.parser.watch(path)
        self.subs.append(
            {
                "path": list(path),
                "mode": mode,
                "on_text": on_text,
                "on_commit": on_commit,
                "on_cancel": on_cancel,
                "on_recover": on_recover,
            }
        )
        return self

    def on_event(self, fn: Callable[..., None]) -> XaiopSink:
        if not callable(fn):
            raise TypeError("XaiopSink.on_event requires a function")
        self.parser.watch_all()
        self.event_listeners.append(fn)
        return self

    def line_limit(self, limit: int) -> XaiopSink:
        self.parser.line_limit(limit)
        return self

    def tree_limit(self, limit: int) -> XaiopSink:
        self.parser.tree_limit(limit)
        return self

    def on_limit(self, fn: Callable[..., Any]) -> XaiopSink:
        self.parser.on_limit(fn)
        return self

    def clear_limit(self) -> XaiopSink:
        self.parser.clear_limit()
        return self

    def on_decide(self, fn: Callable[..., Any]) -> XaiopSink:
        self.parser.on_decide(fn)
        return self

    def clear_decide(self) -> XaiopSink:
        self.parser.clear_decide()
        return self

    def push(self, chunk: str | bytes | bytearray) -> list[dict[str, Any]]:
        return self._dispatch(self.parser.push(chunk))

    def finish(self) -> list[dict[str, Any]]:
        return self._dispatch(self.parser.finish())

    def value(self) -> Any:
        return self.parser.value()

    def _dispatch(self, events: list[dict[str, Any]]) -> list[dict[str, Any]]:
        retracted: list[dict[str, Any]] = []
        for ev in events:
            for fn in self.event_listeners:
                fn(ev)
            if ev["type"] == "content-cancel":
                for sub in self.subs:
                    if not any(_path_eq(p, sub["path"]) for p in ev.get("paths") or []):
                        continue
                    retracted.append(sub)
                    if sub["on_cancel"]:
                        sub["on_cancel"](ev)
                continue
            if ev["type"] == "recover":
                for sub in retracted:
                    if sub["on_recover"]:
                        sub["on_recover"](ev)
                retracted.clear()
                continue
            if ev["type"] not in ("content-text", "content-commit"):
                continue
            for sub in self.subs:
                if not any(_path_eq(p, sub["path"]) for p in ev.get("paths") or []):
                    continue
                if ev["type"] == "content-text" and sub["mode"] == "append" and sub["on_text"]:
                    sub["on_text"](ev["text"], ev)
                if (
                    ev["type"] == "content-commit"
                    and sub["on_commit"]
                    and sub["mode"] != "append"
                ):
                    value = deepcopy(ev["value"]) if sub["mode"] == "clone" else ev["value"]
                    sub["on_commit"](value, ev)
        return events


class DecideGate:
    """Forwards only lines a decide hook kept."""

    def __init__(self, symbol_keys: bool, deciders: list[Callable[..., Any]]) -> None:
        self.parser = XaiopByteParser(mode="walk", symbol_keys=symbol_keys, demux_control=True)
        self.parser.retain_wire()
        for fn in deciders:
            self.parser.on_decide(fn)

    def on_decide(self, fn: Callable[..., Any]) -> DecideGate:
        self.parser.on_decide(fn)
        return self

    def push(self, chunk: str) -> str:
        self.parser.push(chunk)
        return self.parser.take_wire()

    def finish(self) -> str:
        if not self.parser.finished and not self.parser.failed:
            self.parser.finish()
        return self.parser.take_wire()
