"""Synchronous phase subscriptions on a strict XAIOP 0.8 document stream."""

from __future__ import annotations

import codecs
import inspect
import math
import re
from collections.abc import Callable, Sequence
from concurrent.futures import Future
from dataclasses import dataclass
from typing import Any, Literal

from ._selector_data import MISSING, Plan, SelectorData, XaiopSelectorPath
from .clone import clone_json
from .errors import XaiopSelectorError, XaiopSelectorErrorCode, XaiopSyntaxError
from .fragment import XaiopFragment
from .parse import LiveParser
from .types import canonicalize_type, value_matches_type

XaiopSelectorType = str | dict[str, Any]
_Boundary = Literal["dot", "eof"]
_LineState = Literal["start", "head", "raw", "value", "skip", "annotation", "unsupported"]
_UTF8_WINDOW = 16 * 1024
_SAFE_INTEGER = (1 << 53) - 1
_LINE_BREAK = re.compile(r"\r\n?|\n")
_BOM = "\ufeff"


@dataclass(frozen=True, slots=True)
class XaiopSelectionContext:
    """The subscribed path and the one-based phase and line being delivered."""

    path: XaiopSelectorPath
    phase: int
    line: int
    boundary: _Boundary


@dataclass(slots=True)
class _Subscription:
    path: XaiopSelectorPath
    plan: list[Plan]
    accepts: Callable[[Any], bool] | None
    take: Literal["all", "first"]
    constant: bool
    map_value: Callable[[Any, XaiopSelectionContext], Any] | None
    on_value: Callable[[Any, XaiopSelectionContext], Any]
    on_missing: Callable[[XaiopSelectionContext], Any] | None
    on_error: Callable[[XaiopSelectorError], Any] | None
    present: bool = False
    baseline: Any = None
    done: bool = False


def _number(value: Any) -> bool:
    if type(value) not in (int, float):
        return False
    try:
        return math.isfinite(value)
    except OverflowError:
        return False


def _int(value: int | float) -> bool:
    return abs(value) <= _SAFE_INTEGER and (isinstance(value, int) or value.is_integer())


def _compiled_type(expected: dict[str, Any]) -> Callable[[Any], bool]:
    kind = expected["kind"]
    # Subscription numeric types follow the portable wire range rather than
    # distinguishing Python int/float by how the numeric token was written.
    if kind == "int":
        return lambda value: _number(value) and _int(value)
    if kind == "float":
        return lambda value: _number(value) and not _int(value)
    if kind == "array" and "element" in expected:
        accepts = _compiled_type(expected["element"])
        return lambda value: isinstance(value, list) and all(accepts(item) for item in value)
    if kind == "object" and "fields" in expected:
        fields = [
            (key, _compiled_type(field_type), field_type["kind"] == "any")
            for key, field_type in expected["fields"].items()
        ]

        def matches(value: Any) -> bool:
            return isinstance(value, dict) and all(
                accepts(value[key]) if key in value else optional
                for key, accepts, optional in fields
            )

        return matches
    return lambda value: value_matches_type(value, expected)


def _type_matcher(
    expected: XaiopSelectorType | Sequence[XaiopSelectorType] | None,
) -> Callable[[Any], bool] | None:
    if expected is None:
        return None
    entries = expected if isinstance(expected, Sequence) and not isinstance(expected, str) else (expected,)
    if not entries:
        raise TypeError("subscription type union must not be empty")
    matchers = [
        _number if entry == "number"
        else _compiled_type(canonicalize_type("bool" if entry == "boolean" else entry))
        for entry in entries
    ]
    if len(matchers) == 1:
        return matchers[0]
    return lambda value: any(matches(value) for matches in matchers)


def _lookup(root: Any, path: XaiopSelectorPath) -> Any:
    for part in path:
        if isinstance(part, str) and isinstance(root, dict):
            root = root.get(part, MISSING)
        elif isinstance(part, int) and isinstance(root, list) and part < len(root):
            root = root[part]
        else:
            return MISSING
    return root


def _same_value(left: Any, right: Any) -> bool:
    if isinstance(left, bool) or isinstance(right, bool):
        return left is right
    if isinstance(left, (int, float)) and isinstance(right, (int, float)):
        return _binary64(left) == _binary64(right)
    if isinstance(left, dict) and isinstance(right, dict):
        return left.keys() == right.keys() and all(_same_value(left[key], right[key]) for key in left)
    if isinstance(left, list) and isinstance(right, list):
        return len(left) == len(right) and all(_same_value(a, b) for a, b in zip(left, right))
    return left == right


def _binary64(value: int | float) -> float:
    try:
        return float(value)
    except OverflowError:
        return float("-inf") if value < 0 else float("inf")


class XaiopSelector:
    """Select exact paths at phase boundaries. Callbacks must be synchronous."""

    def __init__(
        self, *, operators: Literal["all", "data"] = "all", symbol_keys: bool = False
    ) -> None:
        self._plan = Plan()
        self._subscriptions: list[_Subscription] = []
        self._live: LiveParser | None = None
        self._data: SelectorData | None = None
        if operators == "all":
            self._live = LiveParser({"symbol_keys": symbol_keys})
        elif operators == "data":
            self._data = SelectorData(self._plan, symbol_keys)
        else:
            raise TypeError('operators must be "all" or "data"')
        self._decoder: codecs.IncrementalDecoder | None = None
        self._input: Literal["text", "bytes"] | None = None
        self._busy = False
        self._closed = False
        self._line = 0
        self._phase = 0
        self._dirty = False
        self._started = False
        self._empty_line = False
        self._skip_lf = False
        self._hold_slash = False
        self._state: _LineState = "start"
        self._parts: list[str] = []

    def subscribe(
        self,
        path: Sequence[str | int],
        *,
        on_value: Callable[[Any, XaiopSelectionContext], Any],
        type: XaiopSelectorType | Sequence[XaiopSelectorType] | None = None,
        take: Literal["all", "first"] = "all",
        constant: Literal["verify"] | None = None,
        map: Callable[[Any, XaiopSelectionContext], Any] | None = None,
        on_missing: Callable[[XaiopSelectionContext], Any] | None = None,
        on_error: Callable[[XaiopSelectorError], Any] | None = None,
    ) -> XaiopSelector:
        """Register an exact object-key/array-index path before nonempty input."""
        self._guard()
        if self._input:
            raise TypeError("register subscriptions before feeding the stream")
        if not isinstance(path, Sequence) or isinstance(path, (str, bytes, bytearray, memoryview)):
            raise TypeError("subscription path must be a sequence of keys and indexes")
        selection_path = tuple(path)
        for part in selection_path:
            if not isinstance(part, str) and (
                not isinstance(part, int) or isinstance(part, bool) or not 0 <= part <= _SAFE_INTEGER
            ):
                raise TypeError("subscription indexes must be non-negative safe integers")
        if take not in ("all", "first"):
            raise TypeError('take must be "all" or "first"')
        if constant is not None and constant != "verify":
            raise TypeError('constant must be "verify"')
        if constant == "verify" and take == "first":
            raise TypeError('constant cannot verify a subscription with take="first"')
        if not callable(on_value):
            raise TypeError("subscription requires on_value")
        if any(cb is not None and not callable(cb) for cb in (map, on_missing, on_error)):
            raise TypeError("expected a subscription callback")
        accepts = _type_matcher(type)
        node = self._plan
        plan = [node]
        for part in selection_path:
            child = node.children.get(part)
            if child is None:
                child = node.children[part] = Plan()
                node.single_key = part if len(node.children) == 1 and isinstance(part, str) else None
            node = child
            plan.append(node)
        node.direct += 1
        for step in plan:
            step.active += 1
        self._subscriptions.append(_Subscription(
            selection_path, plan, accepts, take, constant == "verify", map, on_value, on_missing, on_error
        ))
        return self

    def push(self, chunk: str | bytes | bytearray | memoryview) -> XaiopSelector:
        """Consume one text or UTF-8 byte chunk, synchronously publishing dots."""
        self._guard()
        format_: Literal["text", "bytes"]
        block: str | memoryview
        if isinstance(chunk, str):
            format_ = "text"
            block = chunk
        elif isinstance(chunk, (bytes, bytearray, memoryview)):
            format_ = "bytes"
            view = memoryview(chunk)
            if not view.c_contiguous:
                raise TypeError("selector.push requires a C-contiguous bytes-like object")
            block = view.cast("B")
        else:
            raise TypeError("selector.push requires str or a contiguous bytes-like object")
        if not block:
            return self
        if self._input and self._input != format_:
            raise TypeError("use either text or UTF-8 bytes for a selector stream")
        self._input = format_
        self._busy = True
        try:
            if isinstance(block, str):
                self._scan(block)
            else:
                if self._decoder is None:
                    self._decoder = codecs.getincrementaldecoder("utf-8")("strict")
                # Bound the temporary decoded text even for a single large push.
                for start in range(0, len(block), _UTF8_WINDOW):
                    self._scan(self._decode(block[start : start + _UTF8_WINDOW]))
        except BaseException:
            self._close()
            raise
        finally:
            self._busy = False
        return self

    def finish(self) -> XaiopSelector:
        """Commit the final unfinished phase and close the selector."""
        self._guard()
        self._busy = True
        try:
            if self._decoder is not None:
                self._scan(self._decode(b"", final=True))
            if self._started:
                self._end_line()
            if self._dirty:
                self._publish("eof")
        finally:
            self._close()
            self._busy = False
        return self

    def _close(self) -> None:
        self._closed = True
        self._live = None
        self._data = None
        self._decoder = None
        self._parts.clear()
        self._subscriptions.clear()
        self._plan.children.clear()

    def _guard(self) -> None:
        if self._busy:
            raise XaiopSelectorError("busy", "reentrant selector call", line=self._line)
        if self._closed:
            raise XaiopSelectorError("closed", "selector is closed", line=self._line)

    def _decode(self, data: bytes | memoryview, *, final: bool = False) -> str:
        assert self._decoder is not None
        try:
            return self._decoder.decode(data, final=final)
        except UnicodeDecodeError as cause:
            raise XaiopSelectorError(
                "utf8", "invalid or incomplete UTF-8", line=self._line + 1, cause=cause
            ) from cause

    def _scan(self, text: str) -> None:
        if not text:
            return
        start = int(self._skip_lf and text.startswith("\n"))
        self._skip_lf = False
        for newline in _LINE_BREAK.finditer(text, start):
            end = newline.start()
            if end > start:
                self._piece(text, start, end)
            self._end_line()
            start = newline.end()
        if start < len(text):
            self._piece(text, start, len(text))
        elif text.endswith("\r"):
            self._skip_lf = True

    def _piece(self, text: str, start: int, end: int) -> None:
        if self._empty_line:
            raise XaiopSyntaxError("empty line is a Content syntax error", line=self._line + 1)
        data = self._data
        if not self._started:
            self._started = True
            if self._line == 0 and text[start] == _BOM and data is not None:
                start += 1
        if start == end:
            return
        if self._state == "start":
            head = text[start]
            if data is None or head in "<>@":
                self._state = "raw"
            elif head in "=!?&":
                self._state = "unsupported"
                self._parts.append(head)
            elif head == "#":
                self._state = "annotation"
            else:
                self._state = "head"
        if self._state == "head":
            colon = text.find(":", start, end)
            if colon != -1:
                assert data is not None
                if self._parts:
                    key = self._take_parts() + text[start:colon]
                    keep = data.begin_content(key, 0, len(key), self._line + 1)
                else:
                    keep = data.begin_content(text, start, colon, self._line + 1)
                start = colon + 1
                self._state = "value" if keep else "skip"
        if start == end or self._state in ("annotation", "unsupported"):
            return
        if self._state == "skip":
            self._check_escapes(text, start, end)
        else:
            self._parts.append(text[start:end])

    def _check_escapes(self, text: str, start: int, end: int) -> None:
        if self._hold_slash:
            self._check_escape(text[start])
            start += 1
            self._hold_slash = False
        while start < end:
            slash = text.find("\\", start, end)
            if slash == -1:
                break
            if slash + 1 == end:
                self._hold_slash = True
                break
            self._check_escape(text[slash + 1])
            start = slash + 2

    def _check_escape(self, next_: str) -> None:
        if next_ not in "nr\\":
            raise XaiopSyntaxError(f"unknown Content escape \\{next_}", line=self._line + 1)

    def _take_parts(self) -> str:
        text = "".join(self._parts)
        self._parts.clear()
        return text

    def _end_line(self) -> None:
        if not self._started:
            # Trailing blank lines are allowed; a later nonempty line makes
            # the first blank line an interior syntax error.
            self._empty_line = True
            return
        self._line += 1
        state = self._state
        self._state = "start"
        self._started = False
        if self._hold_slash:
            raise XaiopSyntaxError("incomplete Content escape (trailing backslash)", line=self._line)
        if state in ("skip", "annotation"):
            self._dirty = True
            return
        text = self._take_parts()
        data, live = self._data, self._live
        if live is not None:
            dot = text == "." or (self._line == 1 and text == _BOM + ".")
            live.feed_line(text)
        else:
            assert data is not None
            dot = state == "head" and text == "."
            if state == "value":
                data.end_content(text, self._line)
            elif state == "unsupported":
                data.unsupported(text, self._line)
            elif not dot:
                data.structure(text, self._line)
        if dot:
            self._publish("dot")
            if data is not None:
                data.reset()
            self._dirty = False
        else:
            self._dirty = True

    def _publish(self, boundary: _Boundary) -> None:
        self._phase += 1
        if not self._subscriptions:
            return
        data = self._data
        root = self._live.value() if self._live is not None else None
        if isinstance(root, XaiopFragment):
            root = root.entries
        retired: list[_Subscription] = []
        for sub in self._subscriptions:
            raw = data.read(sub.path) if data is not None else _lookup(root, sub.path)
            if raw is MISSING and not sub.present:
                continue
            ctx = XaiopSelectionContext(sub.path, self._phase, self._line, boundary)
            try:
                self._deliver(sub, raw, ctx)
            except XaiopSelectorError as error:
                if sub.on_error is None:
                    raise
                self._invoke("on_error", ctx, sub.on_error, error)
            else:
                if raw is not MISSING and sub.take == "first":
                    sub.done = True
                    retired.append(sub)
        if retired:
            for sub in retired:
                sub.plan[-1].direct -= 1
                for step in sub.plan:
                    step.active -= 1
            if data is not None:
                for sub in retired:
                    data.release(sub.path)
            self._subscriptions = [sub for sub in self._subscriptions if not sub.done]

    def _deliver(self, sub: _Subscription, raw: Any, ctx: XaiopSelectionContext) -> None:
        if raw is MISSING:
            if sub.constant:
                raise self._at("constant", "constant value disappeared", ctx)
            sub.present = False
            if sub.on_missing is not None:
                self._invoke("on_missing", ctx, sub.on_missing, ctx)
            return
        if sub.accepts is not None and not sub.accepts(raw):
            raise self._at("type", "value does not match subscription type", ctx)
        if sub.constant:
            if not sub.present:
                sub.baseline = clone_json(raw)
            elif not _same_value(sub.baseline, raw):
                raise self._at("constant", "constant value changed", ctx)
        sub.present = True
        value = raw if self._data is not None else clone_json(raw)
        if sub.map_value is not None:
            value = self._invoke("map", ctx, sub.map_value, value, ctx)
        self._invoke("on_value", ctx, sub.on_value, value, ctx)

    @staticmethod
    def _at(
        code: XaiopSelectorErrorCode, message: str, ctx: XaiopSelectionContext,
        cause: Exception | None = None,
    ) -> XaiopSelectorError:
        return XaiopSelectorError(code, message, line=ctx.line, phase=ctx.phase, path=ctx.path, cause=cause)

    def _invoke(
        self, name: str, ctx: XaiopSelectionContext, callback: Callable[..., Any], *args: Any
    ) -> Any:
        try:
            result = callback(*args)
            if isinstance(result, Future) or inspect.isasyncgen(result) or inspect.isawaitable(result):
                if inspect.iscoroutine(result):
                    result.close()
                raise TypeError("selector callbacks must be synchronous")
            return result
        except Exception as cause:
            raise self._at("handler", f"{name} callback failed", ctx, cause) from cause
