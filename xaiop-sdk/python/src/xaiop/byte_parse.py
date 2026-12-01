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
_WS = re.compile(r"\s")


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
    return bool(line) and not _operator_head(line[0]) and ":" in line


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


def _line_end(text: str, i: int) -> int:
    """Index of the next line break, or len(text). Search stays inside this line."""
    n = len(text)
    nl = text.find("\n", i)
    if nl == -1:
        cr = text.find("\r", i)
        return n if cr == -1 else cr
    cr = text.find("\r", i, nl)
    return nl if cr == -1 else cr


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


class XaiopByteParser:
    def __init__(
        self,
        *,
        mode: str = "walk",
        symbol_keys: bool = False,
        demux_control: bool = False,
        recover: str = "off",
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
        self.live = (
            LiveParser({"symbolKeys": True})
            if self.mode == "addressable" and symbol_keys
            else LiveParser()
            if self.mode == "addressable"
            else None
        )

    def push(self, chunk: str | bytes | bytearray) -> list[dict[str, Any]]:
        self._guard()
        start = len(self.events)
        self._ingest(_to_bytes(chunk), False)
        self._flush_text()
        return self.events[start:]

    def finish(self) -> list[dict[str, Any]]:
        self._guard()
        start = len(self.events)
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
        return self.events[start:]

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
            )

    def _scan(self, text: str) -> None:
        n = len(text)
        i = 0
        while i < n:
            if self.skip_lf:
                self.skip_lf = False
                if text[i] == "\n":
                    i += 1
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
        end = _line_end(text, i)
        if is_value:
            found = text.find("\\", i, end)
            if found != -1:
                end = found
        elif stop_colon:
            found = text.find(":", i, end)
            if found != -1:
                end = found
        if end > i:
            slice_ = text[i:end]
            if is_value:
                self._append_value(slice_)
            else:
                self._append_line(slice_)
        return self._one(text, end) if end < n else end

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
        if text:
            self.pending_parts.append(text)

    def _append_value(self, text: str) -> None:
        self.line_parts.append(text)
        self.pending_parts.append(text)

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
                    self._fail("syntax", "empty line is a Content syntax error")
                else:
                    self.pending_empty = False
                    self._note("drop")
                    self.completed += 1
            if self.mode == "walk" and ch in _ADDRESS_HEADS and self.recover == "off":
                self._set_line(ch)
                self._fail("address-operator", f"walk mode rejects {ch}")
            self._set_line(ch)
            if ch == ":":
                self._open_content()
                self.state = "gap"
                return
            self.state = "struct" if _operator_head(ch) else "key"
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
                self._fail("syntax", ":value scalar Content is only valid at array level")
        paths = []
        for info in infos:
            if info["kind"] == "array":
                path = list(info["path"]) + [info["length"]]
                if key != "":
                    path.append(key)
            else:
                path = list(info["path"]) + [key]
            paths.append(path)
        self.open = {"key": key, "paths": paths}
        self.pending_parts = []
        self.hold_slash = False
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
                self._fail("syntax", f"unknown Content escape \\{ch}")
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
        text = self._take_pending()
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
                self._fail("syntax", "incomplete Content escape (trailing backslash)")
            self.hold_slash = False
        self._flush_text()
        line = self._line_string()
        self.line_parts = []
        opened = self.open
        self.open = None
        self.pending_parts = []
        self.state = "line"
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
            if self.recover != "off":
                self._on_line_error(line, opened, err)
                return
            if isinstance(err, XaiopByteError):
                if not self.failed:
                    self.failed = True
                    self._emit({"type": "error", "code": err.code, "line": err.line})
                raise
            self._fail("syntax", _strip_line_prefix(str(err)))

    def _drive(self, line: str, opened: dict[str, Any] | None) -> None:
        line_no = self.completed + 1
        if self.expect_body:
            self._emit({"type": "control", "header": self.control_header, "body": line})
            self.expect_body = False
            self.control_header = None
            self.completed += 1
            return
        if line == "":
            if self.recover == "off":
                self._fail("syntax", "empty line is a Content syntax error")
            self._note("drop")
            self.completed += 1
            return
        if self.demux_control and _control_line(line):
            self.expect_body = True
            self.control_header = line
            self.completed += 1
            return
        if opened or _is_content_line(line):
            colon = line.find(":")
            raw_value = "" if colon < 0 else line[colon + 1 :]
            key = opened["key"] if opened else decode_wire_label(line[:colon], self.symbol_keys)
            value = parse_value(raw_value, line_no=line_no)
            paths = opened["paths"] if opened else self._paths_for(key)
            if self.mode == "addressable":
                assert self.live is not None
                self.live.feed_line(line)
            else:
                self.walk.apply_content(key, line_no)
            if not opened:
                self._emit({"type": "content-open", "key": key, "paths": paths})
                text = _display_text(raw_value)
                if text:
                    self._emit({"type": "content-text", "key": key, "paths": paths, "text": text})
            self._emit({"type": "content-commit", "key": key, "paths": paths, "value": value})
            self.completed += 1
            return
        if self.mode == "addressable":
            assert self.live is not None
            self.live.feed_line(line)
        else:
            self.walk.apply_structure(line, line_no)
        self._emit_structure(line)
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

    def _fail(self, code: str, message: str) -> None:
        line = self.completed + 1
        self.failed = True
        self._emit({"type": "error", "code": code, "line": line})
        raise XaiopByteError(message, code=code, line=line)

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
        self.event_listeners.append(fn)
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
