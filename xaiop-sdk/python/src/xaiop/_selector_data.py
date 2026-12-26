"""Cursor and sparse storage for the selector's construction-only mode."""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any, Literal

from .errors import XaiopSelectorError, XaiopSyntaxError
from .label_escape import LABEL_ESCAPE_INTRODUCER, decode_wire_label
from .parse import assert_name, parse_value, split_path_segments
from .wire08 import path_has_typed_segment

XaiopSelectorPath = tuple[str | int, ...]
_Kind = Literal["object", "array"]
MISSING = object()


@dataclass(slots=True)
class Plan:
    """Exact demand and total demand at each prefix of a registered path."""

    direct: int = 0
    active: int = 0
    children: dict[str | int, Plan] = field(default_factory=dict)
    single_key: str | None = None


@dataclass(slots=True)
class _Object:
    plan: Plan | None
    fields: dict[str, Any] = field(default_factory=dict)
    may_have_other_containers: bool = False


@dataclass(slots=True)
class _Array:
    plan: Plan | None
    items: list[Any] | dict[int, Any] | None = None
    length: int = 0

    def get(self, index: int) -> Any:
        if isinstance(self.items, list):
            return self.items[index] if index < len(self.items) else MISSING
        return self.items.get(index, MISSING) if self.items is not None else MISSING

    def add(self, index: int, value: Any) -> None:
        if self.items is None:
            self.items = {}
        if isinstance(self.items, list):
            self.items.append(value)
        else:
            self.items[index] = value


_Container = _Object | _Array


@dataclass(slots=True)
class _Frame:
    kind: _Kind
    node: _Container | None
    covered: bool


def _container(kind: _Kind, plan: Plan | None, covered: bool) -> _Container:
    if kind == "object":
        return _Object(plan)
    return _Array(plan, [] if covered or (plan and plan.direct) else None)


def _entry(node: _Container, part: str | int) -> Any:
    if isinstance(node, _Array):
        return node.get(part) if isinstance(part, int) else MISSING
    return node.fields.get(part, MISSING) if isinstance(part, str) else MISSING


def _snapshot(entry: Any) -> Any:
    if isinstance(entry, _Array):
        # A whole-array subscription has kept every slot. Sparse stores are
        # traversed by index, never published as partial arrays.
        assert isinstance(entry.items, list)
        return [_snapshot(item) for item in entry.items]
    if isinstance(entry, _Object):
        return {key: _snapshot(value) for key, value in entry.fields.items()}
    return entry


def _prune(node: _Container) -> None:
    if node.plan and node.plan.direct:
        return
    if isinstance(node, _Array):
        kept: dict[int, Any] = {}
        if node.plan and node.plan.active:
            for index, demand in node.plan.children.items():
                if not isinstance(index, int) or not demand.active:
                    continue
                item = node.get(index)
                if isinstance(item, (_Object, _Array)):
                    _prune(item)
                elif item is MISSING or not demand.direct:
                    continue
                kept[index] = item
        node.items = kept or None
        return
    for key in list(node.fields):
        value = node.fields[key]
        if isinstance(value, (_Object, _Array)):
            _prune(value)
        else:
            demand = node.plan.children.get(key) if node.plan else None
            if not demand or not demand.direct:
                del node.fields[key]


class SelectorData:
    def __init__(self, plan: Plan, symbol_keys: bool) -> None:
        self._plan = plan
        self._symbol_keys = symbol_keys
        self._root: _Container | None = None
        self._fragment = False
        self._stack: list[_Frame] = []
        self._target: tuple[_Container, str | int] | None = None

    def read(self, path: XaiopSelectorPath) -> Any:
        if self._root is None:
            return MISSING if path else {}
        entry: Any = self._root
        for part in path:
            if not isinstance(entry, (_Object, _Array)):
                return MISSING
            entry = _entry(entry, part)
        return _snapshot(entry)

    def release(self, path: XaiopSelectorPath) -> None:
        """Retire payloads while retaining container shapes used by plain @."""
        node = self._root
        if node is None:
            return
        for part in path:
            if node.plan and node.plan.direct:
                return
            if isinstance(node, _Array) and isinstance(node.items, list):
                _prune(node)
                return
            entry = _entry(node, part)
            if entry is MISSING:
                return
            demand = node.plan.children.get(part) if node.plan else None
            if isinstance(node, _Array) and (not demand or not demand.active):
                assert isinstance(node.items, dict) and isinstance(part, int)
                del node.items[part]
                return
            if not isinstance(entry, (_Object, _Array)):
                if isinstance(node, _Object) and (not demand or not demand.direct):
                    del node.fields[part]
                return
            node = entry
        _prune(node)

    def begin_content(self, text: str, start: int, end: int, line: int) -> bool:
        if self._root is None:
            self._open_root("object", fragment=True)
        frame = self._stack[-1]
        node, covered = frame.node, frame.covered
        if self._symbol_keys and start < end and text[start] == LABEL_ESCAPE_INTRODUCER:
            start += 1
        scalar = start == end
        if scalar and frame.kind == "object":
            raise XaiopSyntaxError(":value scalar Content is only valid at array level", line=line)
        if node is None:
            return False

        if isinstance(node, _Array):
            index = node.length
            node.length += 1
            plan = node.plan.children.get(index) if node.plan else None
            if not covered and (not plan or not plan.active):
                return False
            if scalar:
                if covered or (plan and plan.direct):
                    self._target = (node, index)
                    return True
                return False
            obj = _Object(plan)
            node.add(index, obj)
            node = obj
            covered = covered or bool(plan and plan.direct)

        single_key = node.plan.single_key if node.plan and not covered else None
        if (
            single_key is not None and len(single_key) == end - start
            and text.startswith(single_key, start, end)
        ):
            key = single_key
        else:
            # An off-path scalar may still replace a named container that a
            # later @ would otherwise re-enter.
            if not covered and not node.may_have_other_containers and (
                single_key is not None or not node.plan or not node.plan.active
            ):
                return False
            key = text[start:end]
        demand = node.plan.children.get(key) if node.plan else None
        if not covered and (not demand or not demand.direct):
            node.fields.pop(key, None)
            return False
        self._target = (node, key)
        return True

    def end_content(self, body: str, line: int) -> None:
        value = parse_value(body, line_no=line)
        assert self._target is not None
        node, key = self._target
        self._target = None
        if isinstance(node, _Array):
            assert isinstance(key, int)
            node.add(key, value)
        else:
            assert isinstance(key, str)
            node.fields[key] = value

    def reset(self) -> None:
        self._stack.clear()
        if self._root is not None:
            kind = "array" if isinstance(self._root, _Array) else "object"
            self._enter(kind, self._root, False)

    def structure(self, text: str, line: int) -> None:
        head = text[:1]
        if head == "<":
            if text == "<":
                self.pop(line)
            else:
                name = decode_wire_label(text[1:], self._symbol_keys)
                assert_name(name, line, self._symbol_keys)
                self.pop(line)
                self._named(name, "object", line)
            return
        if head == "@":
            path = text[1:]
            if path_has_typed_segment(path, self._symbol_keys):
                self.unsupported("typed @ path", line)
            names = split_path_segments(path, line, "@", self._symbol_keys)
            if self._root is None:
                self._open_root("object", fragment=False)
            self.reset()
            for name in names[:-1]:
                self._named(name, "object", line)
            # Plain @ replaces an intermediate array but re-enters a final one.
            parent = self._stack[-1].node
            last = names[-1]
            existing = parent.fields.get(last) if isinstance(parent, _Object) else None
            self._named(last, "array" if isinstance(existing, _Array) else "object", line)
            return
        if text in (">", "-"):
            self.anonymous("object" if text == ">" else "array", line)
            return
        if head == ">":
            array = len(text) > 2 and text.endswith("-")
            wire_name = text[1:-1] if array else text[1:]
            parts = [wire_name] if array else wire_name.split(">")
            if (
                not array and len(parts) == 1 and wire_name.startswith("'")
                and self._stack and self._stack[-1].kind == "array"
            ):
                self.unsupported("addressed >", line)
            names = [decode_wire_label(part, self._symbol_keys) for part in parts]
            for name in names:
                assert_name(name, line, self._symbol_keys)
            for name in names:
                self._named(name, "array" if array else "object", line)
            return
        if head and head in "=!?&+~^%'":
            self.unsupported(head, line)
        if not text:
            raise XaiopSyntaxError("empty line is a Content syntax error", line=line)
        raise XaiopSyntaxError(f"Bare Label or unknown line form: {text!r}", line=line)

    def _open_root(self, kind: _Kind, *, fragment: bool) -> None:
        self._root = _container(kind, self._plan, False)
        self._fragment = fragment
        self.reset()

    def pop(self, line: int) -> None:
        if len(self._stack) <= 1:
            raise XaiopSyntaxError("< at Root is illegal", line=line)
        self._stack.pop()

    def _enter(self, kind: _Kind, node: _Container | None, covered: bool) -> None:
        self._stack.append(_Frame(kind, node, covered or bool(node and node.plan and node.plan.direct)))

    def _named(self, key: str, kind: _Kind, line: int) -> None:
        if self._root is None:
            self._open_root("object", fragment=True)
        frame = self._stack[-1]
        if frame.kind == "array":
            raise XaiopSyntaxError("cannot enter a named child from an array Cursor", line=line)
        node = frame.node
        if node is None:
            self._enter(kind, None, False)
            return
        assert isinstance(node, _Object)
        existing = node.fields.get(key)
        expected = _Array if kind == "array" else _Object
        if isinstance(existing, expected):
            self._enter(kind, existing, frame.covered)
        else:
            child = _container(kind, node.plan.children.get(key) if node.plan else None, frame.covered)
            node.fields[key] = child
            if not node.plan or key != node.plan.single_key:
                node.may_have_other_containers = True
            self._enter(kind, child, frame.covered)

    def anonymous(self, kind: _Kind, line: int) -> None:
        if self._root is None:
            self._open_root(kind, fragment=False)
            return
        frame = self._stack[-1]
        if self._fragment or (frame.kind == "object" and kind == "array"):
            raise XaiopSyntaxError(f"cannot open anonymous {kind} at this Cursor", line=line)
        if frame.kind == "array":
            # Plain @ cannot revisit array indexes. Off-path slots do not
            # retain descendants, but their cursor kind still gets validated.
            child = None
            node = frame.node
            if isinstance(node, _Array):
                index = node.length
                node.length += 1
                plan = node.plan.children.get(index) if node.plan else None
                if frame.covered or (plan and plan.active):
                    child = _container(kind, plan, frame.covered)
                    node.add(index, child)
            self._enter(kind, child, frame.covered)

    @staticmethod
    def unsupported(operator: str, line: int) -> None:
        raise XaiopSelectorError(
            "unsupported-operator", f'{operator} requires operators="all"', line=line
        )
