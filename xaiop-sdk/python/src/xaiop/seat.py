"""Opt-in seats. Protocol stays 0.7.0."""

from __future__ import annotations

import copy
import json
import re
from typing import Any, Callable

from .annotation_span import AnnotationSpan
from .byte_parse import DecideGate
from .checkpoint import DotCheckpointEngine
from .control.control import (
    ControlIngest,
    encode_session_frame,
    encode_slice_frame,
)
from .encode import encode_sync

SEAT_CAPABILITY = "xaiop/slice/v1"
_OPS = {"hello", "seq", "open", "yield", "ack", "resume", "snapshot", "leave", "abort"}


class SeatError(Exception):
    def __init__(self, code: str, message: str = "") -> None:
        super().__init__(message or code)
        self.code = code


def _path_key(path: list[Any] | None) -> str:
    return json.dumps(path or [])


def _is_prefix(a: list[Any], b: list[Any]) -> bool:
    if len(a) > len(b):
        return False
    return all(a[i] == b[i] for i in range(len(a)))


def _watch_covers(watches: list[list[Any]] | None, path: list[Any]) -> bool:
    if not watches:
        return True
    return any(_is_prefix(watch, path) or _is_prefix(path, watch) for watch in watches)


def _filter_watched(value: Any, watches: list[list[Any]]) -> Any:
    if not watches or not isinstance(value, dict):
        return value
    out: dict[str, Any] = {}
    for key, child in value.items():
        nested: list[list[Any]] = []
        keep = False
        whole = False
        for watch in watches:
            if not watch or watch[0] != key:
                continue
            keep = True
            if len(watch) == 1:
                whole = True
            else:
                nested.append(list(watch[1:]))
        if not keep:
            continue
        out[key] = child if whole else _filter_watched(child, nested)
    return out


def _padded_hash(line: str) -> bool:
    if not line or line[0] not in (" ", "\t"):
        return False
    trimmed = line.lstrip(" \t")
    return trimmed.startswith("#") and not trimmed.startswith("#!")


def _wire_segments(text: str) -> list[str]:
    if not text:
        return []
    return [seg for seg in text.split(">") if seg != ""]


def _last_phase_lines(text: str) -> list[str]:
    lines = text.splitlines()
    last_dot = -1
    prev_dot = -1
    for i, line in enumerate(lines):
        if line != ".":
            continue
        prev_dot = last_dot
        last_dot = i
    start = prev_dot + 1
    end = len(lines) if last_dot < 0 else last_dot
    return lines[start:end]


def _paths_conflict(a: list[Any], b: list[Any]) -> bool:
    if not a or not b:
        return False
    return _is_prefix(a, b) or _is_prefix(b, a)


def _dig(value: Any, path: list[Any]) -> Any:
    cur = value
    for seg in path:
        if not isinstance(cur, (dict, list)):
            return None
        if isinstance(cur, list):
            if not isinstance(seg, int) or seg >= len(cur):
                return None
            cur = cur[seg]
        else:
            if seg not in cur:
                return None
            cur = cur[seg]
    return cur


def _copy_into(dst: Any, src: Any) -> None:
    if dst is src:
        return
    if isinstance(dst, list) and isinstance(src, list):
        dst[:] = list(src)
        return
    if isinstance(dst, dict) and isinstance(src, dict):
        for key in list(dst):
            if key not in src:
                del dst[key]
        dst.update(src)


def _normalize_handlers(value: Any) -> list[Any]:
    if not value:
        return []
    items = value if isinstance(value, list) else [value]
    return [fn for fn in items if callable(fn)]


def _json_path_segments(path: str | None) -> list[str]:
    if not path:
        return []
    out = []
    for part in str(path).split("."):
        bare = re.sub(r"\[\d+\]", "", part)
        if bare:
            out.append(bare)
    return out


def _pointer_view(live: Any, container: list[str], keys: list[str] | None) -> Any:
    parent = live
    for seg in container:
        if not isinstance(parent, (dict, list)):
            return {}
        try:
            parent = parent[seg]
        except (KeyError, IndexError, TypeError):
            return {}
    if isinstance(parent, list):
        return parent
    if keys is None:
        return parent if isinstance(parent, dict) else {}
    if not isinstance(parent, dict):
        return {}
    return {key: parent[key] for key in keys if key in parent}


def _ends_capture(line: str, depth: int, base_depth: int) -> bool:
    if line == ".":
        return True
    if line[:1] in ("=", "@", "!", "?"):
        return True
    if line == "<" or (line.startswith("<") and len(line) > 1):
        return depth <= base_depth
    return False


def _remount_value(ret: Any) -> Any:
    if isinstance(ret, str):
        try:
            return json.loads(ret)
        except json.JSONDecodeError:
            return {}
    return ret


def _fragment_hits(node: Any, segments: list[str], prefix: list[Any], out: list[list[Any]]) -> None:
    if not segments or not isinstance(node, (dict, list)):
        return
    if isinstance(node, list):
        for i, child in enumerate(node):
            _fragment_hits(child, segments, prefix + [i], out)
        return
    cur: Any = node
    ok = True
    for seg in segments:
        if not isinstance(cur, dict) or seg not in cur:
            ok = False
            break
        cur = cur[seg]
    if ok:
        out.append(prefix + segments)
    for key, child in node.items():
        _fragment_hits(child, segments, prefix + [key], out)


def _queue_write(rec: dict[str, Any], text: str) -> None:
    src = str(rec.get("write_carry") or "") + str(text or "")
    rec["write_carry"] = ""
    if src.endswith("\r") and not src.endswith("\r\n"):
        cut = max(src.rfind("\n"), src.rfind("\r", 0, len(src) - 1))
        if cut < 0:
            rec["write_carry"] = src
            return
        rec["write_carry"] = src[cut + 1 :]
        src = src[: cut + 1]
    if src and not src.endswith("\n"):
        cut = max(src.rfind("\n"), src.rfind("\r"))
        if cut < 0:
            rec["write_carry"] = src
            return
        rec["write_carry"] = src[cut + 1 :]
        src = src[: cut + 1]
    for line in src.replace("\r\n", "\n").replace("\r", "\n").split("\n"):
        if line != "":
            rec["queue"].append(line)


def _open_tail(text: str) -> bool:
    lines = text.replace("\r\n", "\n").replace("\r", "\n").split("\n")
    while lines and lines[-1] == "":
        lines.pop()
    if not lines or lines[-1] == ".":
        return False
    return any(line != "" for line in lines)


def _plant(root: Any, path: list[Any], node: Any) -> Any:
    if not path:
        return node
    cur = root
    for seg in path[:-1]:
        if not isinstance(cur.get(seg), dict):
            cur[seg] = {}
        cur = cur[seg]
    cur[path[-1]] = node
    return root


def _complete_lines(text: str, carry: dict[str, str]) -> list[str]:
    src = carry["v"] + text
    lines: list[str] = []
    i = 0
    while i < len(src):
        n = src.find("\n", i)
        r = src.find("\r", i)
        cut = n if r < 0 else r if n < 0 else min(n, r)
        if cut < 0:
            carry["v"] = src[i:]
            return lines
        if src[cut] == "\r" and cut + 1 >= len(src):
            carry["v"] = src[i:]
            return lines
        end = cut + 1 if src[cut] == "\r" and src[cut + 1] == "\n" else cut
        lines.append(src[i:cut])
        i = end + 1
    carry["v"] = ""
    return lines


class XaiopSession:
    def __init__(self, **opts: Any) -> None:
        self.seats_enabled = opts.get("seats") is True
        self.mode = "split" if opts.get("mode") == "split" else "cross"
        self.quantum_lines = 32 if opts.get("quantum_lines", opts.get("quantumLines")) is None else opts.get("quantum_lines", opts.get("quantumLines"))
        self.max_hold_lines = 32 if opts.get("max_hold_lines", opts.get("maxHoldLines")) is None else opts.get("max_hold_lines", opts.get("maxHoldLines"))
        self.symbol_keys = opts.get("symbol_keys", opts.get("symbolKeys")) is True
        self.session_id = opts.get("session_id", opts.get("sessionId", "sess"))
        self.epoch = opts.get("epoch", 0)
        self.role = opts.get("role", "duplex")
        self._by_id: dict[str, dict[str, Any]] = {}
        self._by_identity: dict[str, dict[str, Any]] = {}
        self._order: list[dict[str, Any]] = []
        self._bound_id: str | None = None
        self._expect_seq: int | None = None
        self._double_stamp = False
        self._seat_mode = False
        self._hello_seen = False
        self._peer_slice = False
        self._socket_budget = 0
        self._socket_bytes = 0
        self._socket_hot = False
        self._on_socket_budget = None
        self._held = ""
        self._line_carry = {"v": ""}
        self._spine_stack: list[str] = []
        self._skip_spine_broadcast = False
        self._grafts_lifted = False
        self._outbound = ""
        self._resume_log = None
        self._joins: list[dict[str, Any]] = []
        self._mounts: list[list[Any]] = []
        self._listeners: dict[str, list[Callable[..., None]]] = {
            "phase": [],
            "state": [],
            "enter": [],
            "leave": [],
            "abort": [],
        }
        self._on_seat_error = opts.get("on_seat_error", opts.get("onSeatError"))
        self._annotation_spans = _normalize_handlers(opts.get("annotation_span", opts.get("annotationSpan")))
        self._closed = False
        self._spine = self._make_engine([])
        self._order.append(self._spine)
        decide = opts.get("on_decide", opts.get("onDecide"))
        self._gate = DecideGate(self.symbol_keys, [decide]) if callable(decide) else None
        self._ingest = ControlIngest(
            {
                "onSession": self._on_session,
                "onSlice": self._on_slice if self.seats_enabled else None,
                "onSeq": self._on_classic_seq,
                "onControlError": lambda err: self._on_control_error(err),
            }
        )

    def _on_control_error(self, err: Any) -> None:
        code = getattr(err, "code", "CONTROL_ERROR")
        self._soft(code, str(err))
        if code == "SLICE_FRAME_SPLIT":
            self._abort_bound("SLICE_FRAME_SPLIT")

    def _abort_bound(self, code: str) -> None:
        rec = self._by_id.get(self._bound_id) if self._bound_id else None
        self._bound_id = None
        self._expect_seq = None
        if rec is not None and rec["state"] != "absent":
            rec["api"].abort(code)

    @property
    def spine(self) -> Any:
        return self._spine["api"]

    def get_resume_state(self, identity: dict[str, Any] | None = None) -> dict[str, Any] | None:
        if identity is None:
            rec = self._spine
        else:
            rec = self._find(identity.get("path") or [], identity.get("parent") or [])
        if rec is None:
            return None
        return {
            "sessionId": self.session_id,
            "parent": list(rec["parent"]) if rec["parent"] else None,
            "path": list(rec["path"]),
            "logSeq": rec["log_seq"],
            "epoch": rec["epoch"],
        }

    def set_resume_log(self, log: Any) -> XaiopSession:
        self._resume_log = log
        return self

    def resume_wire(self, from_seq: int, identity: dict[str, Any] | None = None) -> str:
        if identity is None:
            rec = self._spine
        else:
            rec = self._find(identity.get("path") or [], identity.get("parent") or [])
        if rec is None:
            return ""
        idn = {
            "sessionId": self.session_id,
            "parent": list(rec["parent"]),
            "path": list(rec["path"]),
            "id": rec["id"],
        }
        out = self._resume_log.wires_after(from_seq, idn) if self._resume_log is not None else ""
        if rec.get("phase_sending") and rec.get("open_wire") and rec["out_seq"] > from_seq:
            rest = ""
            take = 0
            for line in rec["queue"][rec["q_at"] :]:
                rest += line + "\n"
                take += 1
                if line == ".":
                    break
            wire = rec.get("open_wire", "") + rest
            out += encode_slice_frame(
                {"op": "seq", "sessionId": self.session_id, "id": rec["id"], "seq": rec["out_seq"]}
            ) + wire
            if take:
                del rec["queue"][rec["q_at"] : rec["q_at"] + take]
            if wire.endswith(".\n"):
                rec["open_wire"] = wire
                rec["log_seq"] = rec["out_seq"]
                rec["phase_sending"] = False
                self._record_closed(rec)
            else:
                rec["open_wire"] = wire
        return out

    def _record_closed(self, rec: dict[str, Any]) -> None:
        wire = rec.get("open_wire") or ""
        rec["open_wire"] = ""
        if self._resume_log is None or not wire:
            return
        self._resume_log.record(
            {
                "seq": rec["log_seq"],
                "wire": wire,
                "sessionId": self.session_id,
                "parent": list(rec["parent"]),
                "path": list(rec["path"]),
                "id": rec["id"],
            }
        )

    def capabilities(self) -> list[str]:
        caps = [
            "xaiop/types/v1",
            "xaiop/session/v1",
            "xaiop/resume/v1",
            "xaiop/ack/v1",
            "xaiop/snapshot/v1",
            "xaiop/seq/v1",
        ]
        if self.seats_enabled:
            caps.append(SEAT_CAPABILITY)
        return caps

    def hello_frame(self, session_id: str | None = None) -> str:
        return encode_session_frame(
            {
                "sessionId": session_id or self.session_id,
                "role": self.role,
                "capabilities": self.capabilities(),
                "epoch": self.epoch,
            }
        )

    def open_slice(self, **opts: Any) -> Any:
        if self._closed:
            raise SeatError("LANE_CLOSED", "session is closed")
        if not self.seats_enabled:
            raise SeatError("SLICE_PEER_CAPABILITY", "seats are off")
        if self._hello_seen and not self._peer_slice:
            raise SeatError("SLICE_PEER_CAPABILITY", "peer did not advertise slice/v1")
        if opts.get("stream_processing", opts.get("streamProcessing", True)) is False:
            raise SeatError("SEAT_REQUIRES_STREAM", "seats require stream processing")
        path = list(opts.get("path") or [])
        parent = [] if opts.get("parent") is None else list(opts.get("parent"))
        role = opts.get("role") or "producer"
        if path and role not in ("producer", "consumer"):
            raise SeatError("SLICE_ROLE_INVALID", "child role must be producer or consumer")
        if opts.get("mount") is True:
            if self._conflicts(path, parent) or self._mount_conflicts(path):
                raise SeatError("SEAT_PATH_CONFLICT", "mount overlaps a live path")
            self._mounts.append(list(path))
            return None
        if self._conflicts(path, parent) or self._mount_conflicts(path):
            raise SeatError("SEAT_PATH_CONFLICT", "path overlaps a live slice")
        if self._cycle(path, parent):
            raise SeatError("SLICE_PARENT_CYCLE", "parent chain must reach the spine")
        ident = opts.get("id") or f"s{len(self._by_id) + 1}"
        rec = self._make_engine(
            path,
            {
                "id": ident,
                "parent": parent,
                "role": role,
                "root": "array" if opts.get("root") == "array" else "object",
                "token": opts.get("endpoint_token", opts.get("endpointToken", f"tok-{ident}")),
                "mode": "split" if opts.get("mode") == "split" else self.mode,
                "quantum_lines": self.quantum_lines
                if opts.get("quantum_lines", opts.get("quantumLines")) is None
                else opts.get("quantum_lines", opts.get("quantumLines")),
                "mount": opts.get("mount") is True,
                "projection": False,
                "annotation_span": opts.get("annotation_span", opts.get("annotationSpan")),
            },
        )
        rec["state"] = "partial"
        rec["reason"] = "hello"
        rec["transport"] = "up"
        self._emit(rec, "enter")
        self._emit(rec, "state")
        return rec["api"]

    def seat(self, path: list[Any], parent: list[Any] | None = None) -> Any:
        rec = self._by_identity.get(f"{_path_key(parent or [])}|{_path_key(path)}")
        return None if rec is None else rec["api"]

    def socket_budget(self, n: int) -> XaiopSession:
        self._socket_budget = n if isinstance(n, int) and not isinstance(n, bool) and n > 0 else 0
        return self

    def on_socket_budget(self, fn: Callable[..., Any]) -> XaiopSession:
        self._on_socket_budget = fn
        return self

    def _note_socket_budget(self, n: int) -> None:
        if not self.seats_enabled or self.mode != "cross" or not self._socket_budget or not n:
            return
        self._socket_bytes += n
        if self._socket_bytes >= self._socket_budget:
            if not self._socket_hot:
                self._socket_hot = True
                if callable(self._on_socket_budget):
                    self._on_socket_budget({"length": self._socket_bytes, "limit": self._socket_budget})
        else:
            self._socket_hot = False

    def lanes(self, opts: dict[str, Any] | None = None) -> XaiopSession:
        opts = opts or {}
        if self._hello_seen and opts.get("mode") and opts.get("mode") != self.mode:
            raise SeatError("LANE_MODE_LOCKED", "lane mode is locked")
        if opts.get("mode") in ("split", "cross"):
            self.mode = opts["mode"]
        return self

    def ingest(self, text: str) -> None:
        if self._closed:
            raise SeatError("LANE_CLOSED", "session is closed")
        self._note_socket_budget(len(text) if isinstance(text, str) else 0)
        if self._gate is not None:
            text = self._gate.push(text)

        def on_wire(wire: str) -> None:
            if self.seats_enabled and not self._hello_seen:
                self._held += wire
                return
            self._feed_document(wire, self._seat_mode)

        self._ingest.push_interleaved(text, on_wire)
        if self.seats_enabled and self._hello_seen and self._held:
            held = self._held
            self._held = ""
            self._feed_document(held, self._seat_mode if self._peer_slice else False)

    def finish(self) -> None:
        wire = self._ingest.flush()
        self._feed_document(wire, self._seat_mode)
        for rec in self._order:
            if not _open_tail(rec["engine"].buffer or ""):
                continue
            if rec.get("has_span"):
                self._snap_grafts(rec)
            rec["engine"].finish()
            rec["log_seq"] += 1
            rec["phase_open"] = False
            rec["empty_phase"] = False
            self._after_phase(rec)

    def join(self, paths: list[list[Any]], log_seq: int = 1, require_present: bool = False) -> dict[str, Any]:
        if not isinstance(log_seq, int) or isinstance(log_seq, bool) or log_seq < 1:
            raise SeatError("JOIN_CUT_INVALID", "join logSeq must be an integer >= 1")
        job: dict[str, Any] = {
            "paths": [list(p) for p in paths],
            "cut": log_seq,
            "require_present": require_present,
            "status": "pending",
            "result": None,
            "code": None,
        }
        if require_present:
            for path in job["paths"]:
                if self._find(path) is None:
                    job["status"] = "failed"
                    job["code"] = "JOIN_SEAT_ABSENT"
                    return job
        self._joins.append(job)
        self._pump_joins()
        return job

    def parallel(self, **spec: Any) -> dict[str, Any]:
        paths = spec.get("paths") or []
        seats = [
            self.open_slice(
                path=path,
                role=spec.get("role") or "consumer",
                mode=spec.get("mode"),
                quantum_lines=spec.get("quantum_lines", spec.get("quantumLines")),
            )
            for path in paths
        ]
        if (spec.get("role") or "consumer") == "producer" and spec.get("announce", True):
            placeholder: dict[str, Any] = {}
            for path in paths:
                _plant(placeholder, path, {})
            self._spine["api"].write_phase(placeholder)
        return {"seats": seats, "value": self.value, "join": lambda: self.join(paths, spec.get("join_log_seq", spec.get("joinLogSeq", 1)))}

    def take_outbound(self) -> str:
        self._schedule()
        out = self._outbound
        self._outbound = ""
        return out

    def value(self) -> Any:
        spine_live = self._spine["engine"].live_value()
        base = spine_live if isinstance(spine_live, dict) else {}
        if not isinstance(base, dict):
            snap = self._spine["engine"].snapshot
            base = snap if isinstance(snap, dict) else {}
        out = base
        out = base
        for rec in self._order:
            if rec is self._spine or not rec["attached"] or rec["projection"]:
                continue
            if self._spine.get("watches") and not _watch_covers(self._spine.get("watches"), rec["path"]):
                if out is base:
                    out = dict(base)
                if len(rec["path"]) == 1:
                    out.pop(rec["path"][0], None)
                continue
            child = rec["engine"].live_value()
            if not isinstance(child, (dict, list)):
                continue
            if rec.get("adopted") is not None and _dig(base, rec["path"]) is rec.get("adopted"):
                continue
            if rec.get("shell_keys"):
                if out is base:
                    out = dict(base)
                _plant(out, rec["path"], {**rec["shell_keys"], **child})
            else:
                _plant(out, rec["path"], child)
        if self._spine.get("watches"):
            return _filter_watched(out, self._spine["watches"])
        return out

    def close(self) -> None:
        self._closed = True
        for job in self._joins:
            if job["status"] == "pending":
                job["status"] = "failed"
                job["code"] = "JOIN_SESSION_CLOSED"

    def transport_down(self, ident: str | None = None) -> None:
        self._mark_transport(ident, "down")

    def transport_up(self, ident: str | None = None) -> None:
        self._mark_transport(ident, "up")

    def _mark_transport(self, ident: str | None, transport: str) -> None:
        rows = [self._by_id[ident]] if ident and ident in self._by_id else [
            rec for rec in self._order if rec["mode"] != "split"
        ] if ident is None else []
        for rec in rows:
            rec["transport"] = transport

    def _mount_conflicts(self, path: list[Any]) -> bool:
        return any(_paths_conflict(mounted, path) for mounted in self._mounts)

    def _apply_mount(self, rec: dict[str, Any], region: dict[str, Any], view: Any) -> None:
        if not any(_path_key(mounted) == _path_key(region["path"]) for mounted in self._mounts):
            return
        live = rec["engine"].live_value()
        if not isinstance(live, dict):
            return
        rel = list(region["path"][len(rec["path"]) :])
        if not rel:
            return
        _plant(live, rel, view)

    def _clear_mount(self, proj: dict[str, Any]) -> None:
        if not any(_path_key(mounted) == _path_key(proj["path"]) for mounted in self._mounts):
            return
        owner = self._by_id.get(proj.get("owner_id")) if proj.get("owner_id") else self._spine
        live = owner["engine"].live_value() if owner else None
        if not isinstance(live, dict):
            return
        rel = list(proj["path"][len(owner["path"]) :])
        if not rel:
            return
        parent = live
        for key in rel[:-1]:
            if not isinstance(parent, dict):
                return
            parent = parent.get(key)
        if isinstance(parent, dict):
            parent.pop(rel[-1], None)

    def _conflicts(self, path: list[Any], parent: list[Any] | None = None) -> bool:
        parent = parent or []
        for rec in self._order:
            if rec["projection"] or rec["state"] == "absent" or not rec["path"] or not path:
                continue
            if _path_key(rec["path"]) == _path_key(path):
                return True
            if _is_prefix(rec["path"], path) and _path_key(parent) == _path_key(rec["path"]):
                continue
            if _is_prefix(path, rec["path"]) and _path_key(rec["parent"]) == _path_key(path):
                continue
            if _paths_conflict(rec["path"], path):
                return True
        return False

    def _cycle(self, path: list[Any], parent: list[Any]) -> bool:
        if not parent:
            return False
        seen = {_path_key(path)}
        cur = parent
        while cur:
            if _path_key(cur) in seen:
                return True
            seen.add(_path_key(cur))
            rec = self._seat_by_path(cur)
            if rec is None:
                return False
            cur = rec["parent"]
        return False

    def _find(self, path: list[Any], parent: list[Any] | None = None) -> dict[str, Any] | None:
        return self._by_identity.get(f"{_path_key(parent or [])}|{_path_key(path)}")

    def _seat_by_path(self, path: list[Any]) -> dict[str, Any] | None:
        key = _path_key(path)
        for rec in self._order:
            if _path_key(rec["path"]) == key:
                return rec
        return None

    def _make_engine(self, path: list[Any], meta: dict[str, Any] | None = None) -> dict[str, Any]:
        meta = meta or {}
        rec: dict[str, Any] = {
            "id": meta.get("id") or ("" if path else "spine"),
            "path": path,
            "parent": meta.get("parent") or [],
            "role": meta.get("role") or "duplex",
            "root": meta.get("root") or "object",
            "token": meta.get("token") or "",
            "mode": meta.get("mode") or "cross",
            "quantum_lines": 32 if meta.get("quantum_lines") is None else meta.get("quantum_lines"),
            "mount": meta.get("mount") is True,
            "projection": meta.get("projection") is True,
            "state": "absent" if path else "partial",
            "reason": "" if path else "hello",
            "transport": "up",
            "log_seq": 0,
            "attached": not path,
            "phase_open": False,
            "epoch": self.epoch,
            "queue": [],
            "q_at": 0,
            "out_seq": 0,
            "phase_sending": False,
            "code": None,
            "engine": None,
            "api": None,
            "span_calls": [],
            "has_span": False,
            "last_escapes": [],
            "region_view": None,
        }
        handlers = [] if rec["projection"] else self._annotation_spans + _normalize_handlers(meta.get("annotation_span"))
        rec["has_span"] = bool(handlers)

        def _on_chunk(_diff: Any, chunk_meta: Any = None) -> None:
            paths = chunk_meta.get("typeCheckEscapePaths") if isinstance(chunk_meta, dict) else None
            rec["last_escapes"] = list(paths) if isinstance(paths, list) else []

        hooks: dict[str, Any] = {"symbolKeys": self.symbol_keys, "onChunk": _on_chunk}
        if handlers:
            def _chain(ann: str, view: Any) -> Any:
                result: Any = AnnotationSpan.KEEP
                for fn in handlers:
                    ret = fn(ann, view)
                    if ret is None:
                        result = None
                        break
                    if ret is not AnnotationSpan.KEEP:
                        result = ret
                        break
                rec["span_calls"].append({"ret": result, "view": view, "ann": ann})
                return result

            hooks["annotationSpan"] = _chain
        rec["engine"] = DotCheckpointEngine(hooks)
        rec["api"] = self._api(rec)
        if rec["id"]:
            self._by_id[rec["id"]] = rec
        self._by_identity[f"{_path_key(rec['parent'])}|{_path_key(rec['path'])}"] = rec
        if path:
            self._order.append(rec)
        return rec

    def _api(self, rec: dict[str, Any]) -> Any:
        session = self

        class _Seat:
            @property
            def path(self) -> list[Any]:
                return list(rec["path"])

            @property
            def state(self) -> str:
                return rec["state"]

            @property
            def reason(self) -> str:
                return rec["reason"]

            @property
            def transport(self) -> str:
                return rec["transport"]

            @property
            def log_seq(self) -> int:
                return rec["log_seq"]

            def phase_events(self) -> int:
                return int(rec.get("phase_events") or 0)

            def trace(self) -> dict[str, Any]:
                return {
                    "sessionId": session.session_id,
                    "parent": list(rec["parent"]) if rec["parent"] else None,
                    "path": list(rec["path"]),
                    "logSeq": rec["log_seq"],
                    "epoch": rec["epoch"],
                }

            def value(self) -> Any:
                if rec.get("empty_phase"):
                    return None
                if rec.get("projection"):
                    view = {} if rec.get("region_view") is None else rec["region_view"]
                    if rec.get("watches"):
                        return _filter_watched(view, rec["watches"])
                    return view
                live = rec["engine"].live_value()
                resolved = live if live is not None else rec["engine"].committed_snapshot
                if rec.get("watches"):
                    return _filter_watched(resolved, rec["watches"])
                return resolved

            def escape_paths(self) -> list[str]:
                return list(rec.get("last_escapes") or [])

            def watch(self, path: list[Any]) -> _Seat:
                if not isinstance(path, list):
                    raise SeatError("SLICE_PAYLOAD", "watch path must be a segment list")
                rec.setdefault("watches", []).append(list(path))
                watch = getattr(rec["engine"], "watch", None)
                if callable(watch):
                    watch(path)
                return self

            def retain_events(self) -> _Seat:
                fn = getattr(rec["engine"], "retain_events", None)
                if callable(fn):
                    fn()
                return self

            def events(self) -> list[str]:
                fn = getattr(rec["engine"], "events", None)
                return list(fn()) if callable(fn) else []

            def write(self, text: str) -> None:
                if session._closed or (rec["state"] == "absent" and rec["reason"] == "aborted"):
                    raise SeatError("LANE_CLOSED", "lane is closed")
                if rec["role"] == "consumer":
                    raise SeatError("SLICE_WRITE_REJECTED", "consumer cannot write")
                _queue_write(rec, text)

            def write_phase(self, value: Any) -> None:
                text = encode_sync(value)
                if not re.search(r"(^|\n)\.\n?$", text):
                    if not text.endswith("\n"):
                        text += "\n"
                    text += ".\n"
                self.write(text)

            def leave(self) -> None:
                rec["state"] = "absent"
                rec["reason"] = "left"
                session._emit(rec, "leave")
                session._emit(rec, "state")
                session._fail_joins(rec, "JOIN_SEAT_LEFT")

            def abort(self, code: str = "aborted") -> None:
                rec["open_wire"] = ""
                rec["phase_sending"] = False
                rec["queue"] = []
                rec["q_at"] = 0
                rec["state"] = "absent"
                rec["reason"] = "aborted"
                rec["code"] = code
                session._emit(rec, "abort")
                session._emit(rec, "state")
                session._fail_joins(rec, "JOIN_SEAT_ABORTED")

            def tree_limit(self, n: int) -> _Seat:
                rec["engine"].tree_limit(n)
                return self

            def budget(self, n: int) -> _Seat:
                rec["engine"].budget(n)
                return self

            def buffer_length(self) -> int:
                return int(rec["engine"].buffer_stats()["length"])

            def on_budget(self, fn: Callable[..., Any]) -> _Seat:
                rec["engine"].on_budget(fn)
                return self

            def on_limit(self, fn: Callable[..., Any]) -> _Seat:
                rec["engine"].on_limit(fn)
                return self

            def compact(self, drop_history: bool = False) -> Any:
                return rec["engine"].compact_committed(drop_history=drop_history)

        return _Seat()

    def _on_classic_seq(self, _body: Any, _frame: Any = None) -> None:
        self._double_stamp = True

    def _on_session(self, body: Any, _frame: Any = None) -> None:
        self._hello_seen = True
        caps = body.get("capabilities") if isinstance(body, dict) else []
        self._peer_slice = isinstance(caps, list) and SEAT_CAPABILITY in caps
        self._seat_mode = self.seats_enabled and self._peer_slice
        if isinstance(body, dict) and body.get("sessionId"):
            self.session_id = body["sessionId"]
        if isinstance(body, dict) and isinstance(body.get("epoch"), int):
            self.epoch = body["epoch"]

    def _on_slice(self, body: Any, _frame: Any = None) -> None:
        if not isinstance(body, dict) or not isinstance(body.get("op"), str):
            self._soft("SLICE_PAYLOAD", "slice frame requires op")
            return
        if body["op"] not in _OPS:
            self._soft("SLICE_UNKNOWN_OP", f"unknown slice op {body['op']}")
            return
        if not self._hello_seen:
            self._soft("SLICE_NO_SESSION", "slice frame before session hello")
            return
        op = body["op"]
        if op == "hello":
            self._hello_slice(body)
        elif op == "seq":
            self._seq_slice(body)
        elif op == "open":
            self._bound_id = body.get("id")
        elif op == "yield":
            self._bound_id = None
        elif op == "leave":
            rec = self._by_id.get(body.get("id"))
            if rec:
                rec["api"].leave()
            self._bound_id = None
        elif op == "abort":
            rec = self._by_id.get(body.get("id"))
            if rec:
                rec["api"].abort(body.get("code") or "aborted")
            self._bound_id = None
        elif op == "ack":
            rec = self._by_id.get(body.get("id"))
            if rec and int(body.get("seq") or 0) > rec["log_seq"]:
                self._soft("SLICE_ACK_AHEAD", "ack ahead")
        elif op == "resume":
            self._resume(body)
        elif op == "snapshot":
            self._snapshot(body)

    def _hello_slice(self, body: dict[str, Any]) -> None:
        path = list(body["path"]) if isinstance(body.get("path"), list) else []
        parent = [] if body.get("parent") is None else list(body.get("parent") or [])
        if not body.get("id") or not body.get("sessionId") or not body.get("role") or not isinstance(body.get("epoch"), int):
            self._soft("SLICE_PAYLOAD", "hello is missing fields")
            return
        if not path:
            self._spine["id"] = body["id"]
            self._spine["token"] = body.get("endpointToken") or self._spine["token"]
            self._spine["role"] = body.get("role") or "duplex"
            self._by_id[body["id"]] = self._spine
            self._spine["state"] = "partial"
            self._spine["reason"] = "hello"
            self._emit(self._spine, "enter")
            self._emit(self._spine, "state")
            return
        if path and body.get("role") not in ("producer", "consumer"):
            self._soft("SLICE_ROLE_INVALID", "bad role")
            return
        if isinstance(body.get("epoch"), int) and body["epoch"] < self.epoch:
            self._soft("SLICE_EPOCH_STALE", "stale epoch")
            return
        existing = self._by_id.get(body["id"]) or self._find(path, parent)
        if existing and existing is not self._spine:
            if existing["state"] != "absent":
                if isinstance(body.get("epoch"), int) and body["epoch"] > existing["epoch"]:
                    self._soft("SLICE_HELLO_CONFLICT", "epoch bump requires leave or abort")
                    return
                same = _path_key(existing["path"]) == _path_key(path) and _path_key(existing["parent"]) == _path_key(parent)
                token_clash = existing["token"] and body.get("endpointToken") and existing["token"] != body.get("endpointToken")
                if not same or token_clash:
                    self._soft("SLICE_DUAL_WRITER" if token_clash else "SLICE_HELLO_CONFLICT", "hello conflicts")
                    return
                return
            if isinstance(body.get("epoch"), int) and body["epoch"] > existing["epoch"]:
                existing["log_seq"] = 0
                existing["epoch"] = body["epoch"]
            existing["state"] = "partial"
            existing["reason"] = "hello"
            if body.get("endpointToken"):
                existing["token"] = body["endpointToken"]
            self._emit(existing, "enter")
            self._emit(existing, "state")
            return
        if self._conflicts(path, parent):
            self._soft("SEAT_PATH_CONFLICT", "path overlaps")
            return
        if self._cycle(path, parent):
            self._soft("SLICE_PARENT_CYCLE", "parent chain must reach the spine")
            return
        rec = self._make_engine(
            path,
            {
                "id": body["id"],
                "parent": parent,
                "role": body["role"],
                "token": body.get("endpointToken") or "",
                "root": "array" if body.get("root") == "array" else "object",
            },
        )
        rec["state"] = "partial"
        rec["parent_absent"] = bool(parent) and self._seat_by_path(parent) is None
        rec["reason"] = "parent-absent" if rec["parent_absent"] else "hello"
        rec["epoch"] = body["epoch"]
        self._emit(rec, "enter")
        self._emit(rec, "state")
        self._release_children(path)

    def _release_children(self, path: list[Any]) -> None:
        parent_rec = self._seat_by_path(path)
        if parent_rec is None or parent_rec["state"] == "absent":
            return
        for rec in self._order:
            if not rec.get("parent_absent") or _path_key(rec["parent"]) != _path_key(path):
                continue
            if self._cycle(rec["path"], rec["parent"]):
                continue
            rec["parent_absent"] = False
            rec["reason"] = "hello"
            rec["state"] = "partial"
            self._emit(rec, "state")
            self._refresh_one(rec)

    def _seq_slice(self, body: dict[str, Any]) -> None:
        rec = self._by_id.get(body.get("id"))
        if rec is None:
            self._soft("SLICE_NOT_FOUND", "seq for unknown slice")
            return
        n = int(body.get("seq") or 0)
        if n < 1:
            self._soft("SLICE_PAYLOAD", "bad seq")
            return
        if self._double_stamp:
            self._double_stamp = False
            self._soft("SLICE_SEQ_DOUBLE", "seq stamped twice")
        if n != rec["log_seq"] + 1:
            self._soft("SLICE_SEQ_GAP", "slice seq gap")
            return
        self._bound_id = body.get("id")
        self._expect_seq = n
        rec["phase_open"] = True
        if rec["state"] == "steady":
            rec["state"] = "partial"
            rec["reason"] = "phase-open"
            self._emit(rec, "state")

    def _feed_document(self, wire: str, seated: bool) -> None:
        for line in _complete_lines(wire, self._line_carry):
            if seated and not self._bound_id:
                self._soft("SLICE_UNBOUND_LINE", "document line without a slice binding")
                continue
            rec = self._by_id.get(self._bound_id) if seated else self._spine
            if rec is None:
                continue
            if not rec["path"] and self._skip_spine_broadcast:
                if line != ".":
                    continue
                self._skip_spine_broadcast = False
                self._close_phase(rec)
                continue
            if not rec["path"] and line.startswith("!") and len(line) > 1:
                action = self._broadcast_action(line[1:])
                if action == "skip":
                    self._skip_spine_broadcast = True
                    continue
                if action == "lift":
                    self._lift_grafts()
            if not rec["path"] and self._blocks_spine(line):
                continue
            if self.seats_enabled and _padded_hash(line):
                continue
            if line == "." and rec.get("has_span"):
                self._snap_grafts(rec)
            rec["engine"].push(line + "\n")
            if line == ".":
                self._close_phase(rec)

    def _close_phase(self, rec: dict[str, Any]) -> None:
        if self._grafts_lifted:
            self._restore_grafts()
        rec["log_seq"] = self._expect_seq if self._expect_seq is not None else rec["log_seq"] + 1
        rec["phase_open"] = False
        body = [line for line in _last_phase_lines(rec["engine"].buffer or "") if line != ""]
        rec["empty_phase"] = len(body) == 0
        self._after_phase(rec)
        self._bound_id = None
        self._expect_seq = None

    def _attached_seats(self) -> list[dict[str, Any]]:
        return [rec for rec in self._order if rec is not self._spine and rec["attached"] and not rec["projection"] and rec["path"]]

    def _broadcast_action(self, path_text: str) -> str:
        segments = _wire_segments(path_text)
        if not segments:
            return "plain"
        hits: list[list[Any]] = []
        _fragment_hits(self._spine["engine"].live_value(), segments, [], hits)
        inside = 0
        outside = 0
        for hit in hits:
            if self._hit_inside_seat(hit):
                inside += 1
            else:
                outside += 1
        if inside == 0:
            return "plain"
        if outside == 0:
            return "skip"
        return "lift"

    def _hit_inside_seat(self, path: list[Any]) -> bool:
        return any(_is_prefix(rec["path"], path) for rec in self._attached_seats())

    def _lift_grafts(self) -> None:
        spine_val = self._spine["engine"].live_value()
        if not isinstance(spine_val, dict):
            return
        for rec in self._attached_seats():
            node = _dig(spine_val, rec["path"])
            if node is None:
                continue
            rec["_held"] = node
            _plant(spine_val, rec["path"], [] if rec["root"] == "array" else {})
            rec["_lifted"] = True
            self._grafts_lifted = True

    def _restore_grafts(self) -> None:
        spine_val = self._spine["engine"].live_value()
        for rec in self._order:
            if not rec.get("_lifted"):
                continue
            held = rec.get("_held")
            if isinstance(spine_val, dict) and isinstance(held, (dict, list)):
                _plant(spine_val, rec["path"], held)
            rec["_lifted"] = False
            rec["_held"] = None
        self._grafts_lifted = False

    def _hits_seat(self, path: list[str]) -> bool:
        key = _path_key(path)
        for rec in self._attached_seats():
            if _path_key(rec["path"]) == key or (_is_prefix(rec["path"], path) and len(rec["path"]) < len(path)):
                return True
        return False

    def _blocks_spine(self, line: str) -> bool:
        enter_named = line.startswith(">") and len(line) > 1 and not (line.endswith("-") and len(line) > 2)
        if line.startswith("@") or line.startswith("="):
            if self._hits_seat(_wire_segments(line[1:])):
                self._soft("SEAT_SPINE_INTRUSION", "spine write entered a seat")
                return True
        elif enter_named and self._hits_seat(self._spine_stack + [line[1:]]):
            self._soft("SEAT_SPINE_INTRUSION", "spine write entered a seat")
            return True
        elif self._hits_seat(self._spine_stack) and line != "." and line != "<" and not line.startswith("<") and not line.startswith("&"):
            self._soft("SEAT_SPINE_INTRUSION", "spine write entered a seat")
            return True
        self._move_spine_cursor(line)
        return False

    def _move_spine_cursor(self, line: str) -> None:
        if line == ".":
            self._spine_stack = []
            return
        if line in (">", "-"):
            self._spine_stack.append("")
            return
        if line.startswith(">") and line.endswith("-") and len(line) > 2:
            self._spine_stack.append(line[1:-1])
            return
        if line.startswith(">") and len(line) > 1:
            self._spine_stack.append(line[1:])
            return
        if line == "<":
            if self._spine_stack:
                self._spine_stack.pop()
            return
        if line.startswith("<"):
            name = line[1:]
            while self._spine_stack and self._spine_stack[-1] != name:
                self._spine_stack.pop()
            if self._spine_stack:
                self._spine_stack.pop()
            return
        if line.startswith("=") or line.startswith("@"):
            self._spine_stack = _wire_segments(line[1:])

    def _after_phase(self, rec: dict[str, Any]) -> None:
        rec["phase_events"] = int(rec.get("phase_events") or 0) + 1
        self._apply_span_graft_policy(rec)
        if not rec["path"]:
            self._refresh_grafts()
        else:
            self._refresh_one(rec)
        if rec["attached"] and not rec["phase_open"]:
            rec["state"] = "steady"
            rec["reason"] = "phase-closed"
        self._emit(rec, "phase")
        self._emit(rec, "state")
        self._note_projections(rec)
        self._pump_joins()
        rec["span_calls"] = []

    def _refresh_grafts(self) -> None:
        for rec in self._order:
            if rec is self._spine or rec["projection"]:
                continue
            self._refresh_one(rec)

    def _refresh_one(self, rec: dict[str, Any]) -> None:
        if rec.get("parent_absent"):
            rec["attached"] = False
            rec["state"] = "partial"
            rec["reason"] = "parent-absent"
            return
        spine_val = self._spine["engine"].live_value()
        node = _dig(spine_val, rec["path"])
        want_array = rec["root"] == "array"
        ok = isinstance(node, list) if want_array else isinstance(node, dict)
        if not ok:
            if node is not None:
                rec["attached"] = False
                rec["state"] = "partial"
                rec["reason"] = "root-mismatch"
                self._soft("SEAT_ROOT_MISMATCH", "root kind does not match")
                return
            if rec["attached"]:
                rec["attached"] = False
                rec["state"] = "partial"
                rec["reason"] = "path-lost"
                return
            if rec["log_seq"] > 0 or rec["phase_open"]:
                rec["reason"] = "orphan"
                rec["state"] = "partial"
            return
        was_attached = rec["attached"]
        child = rec["engine"].live_value()
        empty_adopt = child is not node and (
            (want_array and isinstance(node, list) and len(node) == 0 and isinstance(child, list))
            or (not want_array and isinstance(node, dict) and isinstance(child, dict) and len(node) == 0)
        )
        plain_shell = (
            not was_attached
            and not empty_adopt
            and isinstance(child, dict)
            and isinstance(node, dict)
            and len(node) > 0
        )
        if rec.get("adopted") is node and isinstance(child, (dict, list)):
            _copy_into(rec["adopted"], child)
        elif empty_adopt:
            if isinstance(spine_val, dict):
                _plant(spine_val, rec["path"], child)
            rec["adopted"] = child
            rec["shell_node"] = None
            rec["shell_keys"] = None
        elif plain_shell:
            rec["shell_node"] = node
            rec["shell_keys"] = dict(node)
        elif was_attached and isinstance(child, (dict, list)) and child is not node and node is not rec.get("shell_node"):
            self._soft("SEAT_SPAN_COVERS_GRAFT", "span did not replace an attached graft")
            if isinstance(spine_val, dict):
                _plant(spine_val, rec["path"], child)
            rec["shell_node"] = None
            rec["shell_keys"] = None
            rec["adopted"] = None
        elif not rec.get("shell_node") and isinstance(child, (dict, list)) and isinstance(spine_val, dict):
            _plant(spine_val, rec["path"], child)
            rec["adopted"] = None
        rec["attached"] = True
        if not rec["phase_open"] and rec["log_seq"] > 0 and rec["state"] != "steady":
            rec["state"] = "steady"
            rec["reason"] = "attached"
            self._emit(rec, "state")

    def _snap_grafts(self, rec: dict[str, Any]) -> None:
        spine_val = self._spine["engine"].live_value()
        for graft in self._attached_seats():
            if rec is not self._spine and not _is_prefix(rec["path"], graft["path"]):
                continue
            node = _dig(spine_val, graft["path"])
            graft["_span_node"] = node
            graft["_span_snap"] = copy.deepcopy(node) if isinstance(node, (dict, list)) else node

    def _restore_graft_snap(self, graft: dict[str, Any]) -> None:
        node = graft.get("_span_node")
        if not isinstance(node, (dict, list)):
            return
        spine_val = self._spine["engine"].live_value()
        if not isinstance(spine_val, dict):
            return
        current = _dig(spine_val, graft["path"])
        if current is node:
            _copy_into(node, graft.get("_span_snap"))
        else:
            _plant(spine_val, graft["path"], node)
            _copy_into(node, graft.get("_span_snap"))

    def _graft_exact(self, path: list[Any]) -> dict[str, Any] | None:
        key = _path_key(path)
        for graft in self._attached_seats():
            if _path_key(graft["path"]) == key:
                return graft
        return None

    def _graft_covering(self, path: list[Any]) -> dict[str, Any] | None:
        found = None
        for graft in self._attached_seats():
            if not _is_prefix(graft["path"], path):
                continue
            if found is None or len(graft["path"]) > len(found["path"]):
                found = graft
        return found

    def _remount_hits(self, owner: dict[str, Any], container: list[str], obj: Any, graft_path: list[Any]) -> bool:
        prefix = list(owner["path"]) + container
        if _is_prefix(graft_path, prefix) and len(graft_path) < len(prefix):
            return True
        if not _is_prefix(prefix, graft_path):
            return False
        rest = graft_path[len(prefix) :]
        if not rest:
            return True
        cur = obj
        for seg in rest:
            if not isinstance(cur, dict) or seg not in cur:
                return False
            cur = cur[seg]
        return True

    def _apply_span_graft_policy(self, rec: dict[str, Any]) -> None:
        calls = rec.get("span_calls") or []
        if not calls:
            return
        live = rec["engine"].live_value()
        reported = {"v": False}

        def report() -> None:
            if reported["v"]:
                return
            reported["v"] = True
            self._soft("SEAT_SPAN_COVERS_GRAFT", "span did not replace an attached graft")

        for call in calls:
            view = call.get("view")
            container = _json_path_segments(getattr(view, "path", "") if view is not None else "")
            if call.get("ret") is None:
                self._drop_captured(rec, live, container, getattr(view, "json", None) if view is not None else None, report)
            elif call.get("ret") is not AnnotationSpan.KEEP:
                self._shield_remount(rec, container, _remount_value(call.get("ret")), report)

    def _drop_captured(self, rec: dict[str, Any], live: Any, container: list[str], payload: Any, report: Callable[[], None]) -> None:
        if not isinstance(payload, dict):
            return
        container_path = list(rec["path"]) + container
        inside = self._graft_covering(container_path)
        if inside is not None and _path_key(inside["path"]) != _path_key(container_path):
            report()
            self._restore_graft_snap(inside)
            return
        exact_container = self._graft_exact(container_path)
        if exact_container is not None:
            report()
            self._restore_graft_snap(exact_container)
            return
        parent = live
        for seg in container:
            if not isinstance(parent, dict):
                return
            parent = parent.get(seg)
        for key, child in payload.items():
            path = container_path + [key]
            exact = self._graft_exact(path)
            deeper = [graft for graft in self._attached_seats() if _is_prefix(path, graft["path"])]
            if exact is not None or deeper:
                report()
                if exact is not None:
                    self._restore_graft_snap(exact)
                for graft in deeper:
                    self._restore_graft_snap(graft)
                if exact is None and isinstance(child, dict):
                    self._drop_captured(rec, live, container + [key], child, report)
                continue
            if isinstance(parent, dict) and key in parent:
                del parent[key]

    def _shield_remount(self, rec: dict[str, Any], container: list[str], obj: Any, report: Callable[[], None]) -> None:
        if not isinstance(obj, (dict, list)):
            return
        for graft in self._attached_seats():
            if not self._remount_hits(rec, container, obj, graft["path"]):
                continue
            report()
            self._restore_graft_snap(graft)

    def _add_region_key(self, regions: list[dict[str, Any]], depth: int, key: str) -> None:
        for region in reversed(regions):
            if not region["name"] or region["depth"] != depth:
                continue
            if key not in region["keys"]:
                region["keys"].append(key)
            return

    def _apply_span_liveness(self, regions: list[dict[str, Any]], calls: list[dict[str, Any]]) -> None:
        for region in regions:
            region["live"] = True
        if not calls:
            return
        call_at = 0
        site = None
        for region in regions:
            if not region.get("enclosed"):
                site = region
                region["span"] = calls[call_at] if call_at < len(calls) else None
                call_at += 1
            else:
                region["enclosed_by"] = site
            call = region.get("span") or (region.get("enclosed_by") or {}).get("span")
            if not call:
                continue
            if call.get("ret") is None:
                region["live"] = False
            elif call.get("ret") is not AnnotationSpan.KEEP:
                region["live"] = bool(region.get("span")) and bool(region["name"])
                if region.get("span"):
                    region["remount"] = _remount_value(call.get("ret"))

    def _region_view(self, rec: dict[str, Any], region: dict[str, Any]) -> Any:
        live = rec["engine"].live_value()
        container = region["container"]
        keys = region["keys"]
        remount = region.get("remount")
        if isinstance(remount, (dict, list)):
            view = region.get("span", {}).get("view") if isinstance(region.get("span"), dict) else None
            container = _json_path_segments(getattr(view, "path", "") if view is not None else "")
            if isinstance(remount, list):
                return _pointer_view(live, container, None)
            keys = list(remount.keys())
        return _pointer_view(live, container, keys)

    def _note_projections(self, rec: dict[str, Any]) -> None:
        regions: list[dict[str, Any]] = []
        stack: list[dict[str, Any]] = []
        key_stack: list[str] = []
        depth = 0
        capture = None
        for line in _last_phase_lines(rec["engine"].buffer or ""):
            if capture is not None and _ends_capture(line, depth, capture["base"]):
                capture = None
            if line.startswith("#") and not line.startswith("#!"):
                enclosed = capture is not None
                name = line[1:].strip()
                parent_path = list(rec["path"])
                for frame in reversed(stack):
                    if frame["depth"] < depth:
                        parent_path = list(frame["path"])
                        break
                path = parent_path + [name] if name else list(parent_path)
                region = {
                    "name": name,
                    "depth": depth,
                    "path": path,
                    "container": [key for key in key_stack if key != ""],
                    "keys": [],
                    "id": f"proj:{rec['id']}:{_path_key(path)}" if name else "",
                    "live": True,
                    "enclosed": enclosed,
                }
                regions.append(region)
                if name:
                    stack.append({"depth": depth, "path": path})
                if not enclosed:
                    capture = {"base": depth}
                continue
            if line in (">", "-"):
                depth += 1
                key_stack.append("")
                continue
            if line.startswith(">") and line.endswith("-") and len(line) > 2:
                key = line[1:-1]
                self._add_region_key(regions, depth, key)
                depth += 1
                key_stack.append(key)
                continue
            if line.startswith(">") and len(line) > 1:
                key = line[1:]
                self._add_region_key(regions, depth, key)
                depth += 1
                key_stack.append(key)
                continue
            if line == "<" or (line.startswith("<") and len(line) > 1):
                depth = max(0, depth - 1)
                if key_stack:
                    key_stack.pop()
                while stack and stack[-1]["depth"] > depth:
                    stack.pop()
                continue
            colon = line.find(":")
            if colon > 0 and line[:1] not in ("!", "@", "=", "&", "?"):
                self._add_region_key(regions, depth, line[:colon])
        self._apply_span_liveness(regions, rec.get("span_calls") or [])
        seen: set[str] = set()
        for region in regions:
            if not region["name"]:
                self._soft("PROJECTION_NAME_EMPTY", "empty projection name")
                continue
            if not region["live"]:
                continue
            if region["id"] in seen:
                self._soft("PROJECTION_NAME_DUP", "duplicate projection name")
                continue
            seen.add(region["id"])
            self._touch_projection(rec, region)
        for other in list(self._order):
            if not other["projection"] or other["state"] == "absent" or other.get("owner_id") != rec["id"]:
                continue
            if other["id"] in seen:
                continue
            other["state"] = "absent"
            other["reason"] = "left"
            other["attached"] = False
            self._clear_mount(other)
            self._emit(other, "leave")

    def _touch_projection(self, rec: dict[str, Any], region: dict[str, Any]) -> None:
        view = self._region_view(rec, region)
        self._apply_mount(rec, region, view)
        existing = self._by_id.get(region["id"])
        if existing is not None:
            existing["owner_id"] = rec["id"]
            existing["log_seq"] = rec["log_seq"]
            existing["attached"] = True
            existing["region_view"] = view
            if existing["state"] == "absent":
                existing["state"] = "partial"
                existing["reason"] = "projected"
                self._emit(existing, "enter")
            return
        proj = self._make_engine(
            list(region["path"]),
            {"id": region["id"], "parent": list(region["path"][:-1]), "role": "consumer", "projection": True},
        )
        proj["owner_id"] = rec["id"]
        proj["region_view"] = view
        proj["state"] = "partial"
        proj["reason"] = "projected"
        proj["attached"] = True
        proj["log_seq"] = rec["log_seq"]
        self._emit(proj, "enter")

    def _pump_joins(self) -> None:
        for job in self._joins:
            if job["status"] != "pending":
                continue
            snaps = []
            ready = True
            for path in job["paths"]:
                rec = self._find(path)
                if rec is None or rec["log_seq"] < job["cut"]:
                    ready = False
                    break
                if rec.get("empty_phase"):
                    value = None
                else:
                    value = rec["engine"].committed_snapshot if rec["engine"].committed_snapshot is not None else rec["engine"].live_value()
                    if value is None:
                        ready = False
                        break
                snaps.append({"path": list(path), "value": copy.deepcopy(value)})
            if ready:
                job["status"] = "satisfied"
                job["result"] = snaps

    def _fail_joins(self, rec: dict[str, Any], code: str) -> None:
        for job in self._joins:
            if job["status"] != "pending":
                continue
            if any(_path_key(p) == _path_key(rec["path"]) for p in job["paths"]):
                job["status"] = "failed"
                job["code"] = code

    def _soft(self, code: str, message: str) -> None:
        err = SeatError(code, message)
        if callable(self._on_seat_error):
            self._on_seat_error(err)

    def _emit(self, rec: dict[str, Any], kind: str) -> None:
        ev = {
            "type": kind,
            "sessionId": self.session_id,
            "parent": list(rec["parent"]) if rec["parent"] else None,
            "path": list(rec["path"]),
            "logSeq": rec["log_seq"],
            "state": rec["state"],
            "reason": rec["reason"],
            "provisional": False,
            "value": rec["api"].value() if kind == "phase" else None,
            "code": rec.get("code"),
        }
        for fn in self._listeners.get(kind, []):
            fn(ev)

    def _resume(self, body: dict[str, Any]) -> None:
        rec = self._by_id.get(body.get("id"))
        if rec is None:
            self._soft("SLICE_NOT_FOUND", "resume target missing")
            return
        try:
            from_seq = int(body.get("fromSeq"))
        except (TypeError, ValueError):
            self._soft("SLICE_PAYLOAD", "bad resume")
            return
        if from_seq < 0:
            self._soft("SLICE_PAYLOAD", "bad resume")
            return
        if from_seq > rec["log_seq"]:
            self._soft("SLICE_RESUME_FUTURE", "fromSeq is in the future")
            return
        path = body.get("path") if isinstance(body.get("path"), list) else []
        parent = [] if body.get("parent") is None else list(body.get("parent") or [])
        epoch = body.get("epoch")
        if (
            _path_key(rec["path"]) != _path_key(path)
            or _path_key(rec["parent"]) != _path_key(parent)
            or (isinstance(epoch, int) and not isinstance(epoch, bool) and epoch != rec["epoch"])
        ):
            self._soft("SLICE_RESUME_MISMATCH", "resume identity mismatch")
            return
        rec["resume_from"] = from_seq
        rec["transport"] = "up"

    def _snapshot(self, body: dict[str, Any]) -> None:
        rec = self._by_id.get(body.get("id"))
        if rec is None:
            self._soft("SLICE_NOT_FOUND", "snapshot target missing")
            return
        try:
            seq = int(body.get("seq"))
        except (TypeError, ValueError):
            self._soft("SLICE_RESUME_MISMATCH", "snapshot seq does not match resume")
            return
        if seq != rec.get("resume_from") or "tree" not in body:
            self._soft("SLICE_RESUME_MISMATCH", "snapshot seq does not match resume")
            return
        if rec["log_seq"] > 0:
            return
        tree = body.get("tree")
        if tree is None:
            rec["empty_phase"] = True
            rec["log_seq"] = seq
            rec["phase_open"] = False
            return
        try:
            wire = encode_sync(tree)
        except Exception:
            self._soft("SLICE_PAYLOAD", "snapshot tree")
            return
        if not wire.endswith("\n"):
            wire += "\n"
        rec["engine"].push(wire)
        if not wire.endswith(".\n"):
            rec["engine"].push(".\n")
        rec["empty_phase"] = False
        rec["log_seq"] = seq
        rec["phase_open"] = False
        if rec["path"]:
            self._refresh_one(rec)

    def _schedule(self) -> None:
        if self.seats_enabled and not self._peer_slice:
            return
        def pending(rec: dict[str, Any]) -> bool:
            return rec["q_at"] < len(rec["queue"])

        ready = [rec for rec in self._order if pending(rec) and rec["role"] != "consumer"]
        if not ready:
            return
        if not self.seats_enabled or self.mode == "split" or len(ready) == 1:
            for rec in ready:
                while rec["q_at"] < len(rec["queue"]):
                    self._emit_queued(rec, len(rec["queue"]) - rec["q_at"])
            return
        guard = 0
        while any(pending(rec) for rec in ready) and guard < 100000:
            guard += 1
            for rec in ready:
                if not pending(rec):
                    continue
                if rec.get("paused_open") and any(other is not rec and pending(other) for other in ready):
                    self._outbound += encode_slice_frame(
                        {"op": "yield", "sessionId": self.session_id, "id": rec["id"]}
                    )
                    rec["paused_open"] = False
                    continue
                quantum = self.max_hold_lines if rec["quantum_lines"] == 0 else rec["quantum_lines"]
                n = min(quantum, self.max_hold_lines, len(rec["queue"]) - rec["q_at"])
                self._emit_queued(rec, n)

    def _emit_queued(self, rec: dict[str, Any], n: int) -> None:
        if not n:
            return
        if not self.seats_enabled:
            for _ in range(n):
                if rec["q_at"] >= len(rec["queue"]):
                    break
                self._outbound += rec["queue"][rec["q_at"]] + "\n"
                rec["q_at"] += 1
            return
        if not rec["phase_sending"]:
            rec["out_seq"] += 1
            self._outbound += encode_slice_frame(
                {"op": "seq", "sessionId": self.session_id, "id": rec["id"], "seq": rec["out_seq"]}
            )
            rec["phase_sending"] = True
        else:
            self._outbound += encode_slice_frame(
                {"op": "open", "sessionId": self.session_id, "id": rec["id"]}
            )
        for _ in range(n):
            if rec["q_at"] >= len(rec["queue"]):
                break
            line = rec["queue"][rec["q_at"]]
            rec["q_at"] += 1
            self._outbound += line + "\n"
            rec["open_wire"] = rec.get("open_wire", "") + line + "\n"
            if line == ".":
                rec["phase_sending"] = False
                rec["log_seq"] = rec["out_seq"]
                self._record_closed(rec)
                break
        if rec["phase_sending"] and rec["q_at"] < len(rec["queue"]):
            self._outbound += encode_slice_frame(
                {"op": "yield", "sessionId": self.session_id, "id": rec["id"]}
            )
            rec["paused_open"] = False
        else:
            rec["paused_open"] = rec["phase_sending"]
