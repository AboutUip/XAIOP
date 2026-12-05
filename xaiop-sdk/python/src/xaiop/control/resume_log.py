"""Outbound phase wire log for producer-side resume."""

from __future__ import annotations

import json
from typing import Any

from .control import encode_slice_frame, stamp_wire_with_log_seq


class XaiopResumeLogError(Exception):
    def __init__(
        self,
        message: str,
        *,
        code: str = "RESUME_LOG",
        seq: int | None = None,
    ) -> None:
        super().__init__(message)
        self.code = code
        self.seq = seq


class ResumeWireLog:
    def __init__(self) -> None:
        self._entries: list[dict[str, Any]] = []
        self._lanes: dict[str, list[dict[str, Any]]] = {}

    @property
    def size(self) -> int:
        return len(self._entries)

    @property
    def highest_seq(self) -> int:
        if not self._entries:
            return 0
        return self._entries[-1]["seq"]

    def record(self, entry: dict[str, Any]) -> ResumeWireLog:
        seq = entry.get("seq")
        if not isinstance(seq, int) or seq < 1:
            raise TypeError("ResumeWireLog.record requires seq >= 1")
        if not isinstance(entry.get("wire"), str):
            raise TypeError("ResumeWireLog.record requires wire string")
        lane = self._lane_of(entry)
        rows = self._lanes.get(lane, []) if lane else self._entries
        last = rows[-1]["seq"] if rows else 0
        if seq <= last:
            raise XaiopResumeLogError(
                f"ResumeWireLog seq must be strictly increasing "
                f"(got {seq}, last {last})",
                code="RESUME_LOG_SEQ",
                seq=seq,
            )
        stored = {
            "seq": seq,
            "wire": entry["wire"],
            "committed": entry.get("committed"),
            "sessionId": entry.get("sessionId") or entry.get("session_id") or "",
            "parent": entry.get("parent") or [],
            "path": entry.get("path") or [],
            "id": entry.get("id") or "",
        }
        if lane:
            rows.append(stored)
            self._lanes[lane] = rows
        else:
            self._entries.append(stored)
        return self

    def wires_after(self, from_seq: int, identity: dict[str, Any] | None = None) -> str:
        return self._join_after(from_seq, True, identity)

    def wires_after_raw(self, from_seq: int, identity: dict[str, Any] | None = None) -> str:
        return self._join_after(from_seq, False, identity)

    def _join_after(self, from_seq: int, stamp: bool, identity: dict[str, Any] | None = None) -> str:
        n = int(from_seq)
        if n < 0:
            raise TypeError("wires_after requires non-negative integer fromSeq")
        lane = self._lane_of(identity) if identity else ""
        rows = self._lanes.get(lane, []) if lane else self._entries
        out = ""
        for e in rows:
            if e["seq"] > n:
                out += self._stamp(e, identity) if stamp else e["wire"]
        return out

    def _stamp(self, entry: dict[str, Any], identity: dict[str, Any] | None) -> str:
        idn = identity or entry
        if identity is not None and isinstance(identity.get("path"), list):
            path = list(identity.get("path") or [])
        else:
            path = list(entry.get("path") or [])
        id_ = (identity or {}).get("id") or entry.get("id") or ""
        if not path and not id_:
            return stamp_wire_with_log_seq(entry["seq"], entry["wire"])
        return encode_slice_frame(
            {
                "op": "seq",
                "sessionId": idn.get("sessionId") or entry.get("sessionId") or "",
                "id": id_ or ".".join(path),
                "seq": entry["seq"],
            }
        ) + entry["wire"]

    def _lane_of(self, entry: dict[str, Any] | None) -> str:
        if not entry:
            return ""
        path = entry.get("path") or []
        parent = entry.get("parent") or []
        if not path and not parent:
            return ""
        return json.dumps(
            {
                "sessionId": entry.get("sessionId") or entry.get("session_id") or "",
                "parent": parent,
                "path": path,
            }
        )

    def clear(self) -> ResumeWireLog:
        self._entries.clear()
        self._lanes.clear()
        return self


def merge_seats_resume_state(
    base: dict[str, Any] | None,
    slice_state: dict[str, Any] | None,
    *,
    inbound_seq: int,
    outbound_seq: int | None = None,
) -> dict[str, Any] | None:
    """Overlay a seat cursor on the connection resume object.

    ``seq`` stays the control-plane cursor. ``logSeq``, ``path``, and ``epoch``
    come from the seat slice.
    """
    if not slice_state:
        return None
    out: dict[str, Any] = {}
    if base:
        out.update(base)
    out.update(slice_state)
    if slice_state.get("sessionId") is not None:
        out["sessionId"] = slice_state["sessionId"]
    elif base and base.get("sessionId") is not None:
        out["sessionId"] = base["sessionId"]
    out["seq"] = base.get("seq") if base and base.get("seq") is not None else 0
    out["logSeq"] = slice_state.get("logSeq")
    out["inboundSeq"] = inbound_seq
    if slice_state.get("epoch") is not None:
        out["epoch"] = slice_state["epoch"]
    elif base and base.get("epoch") is not None:
        out["epoch"] = base["epoch"]
    else:
        out["epoch"] = 0
    path = slice_state.get("path") or []
    out["path"] = list(path)
    parent = slice_state.get("parent")
    out["parent"] = list(parent) if isinstance(parent, list) else parent
    if outbound_seq is not None:
        out["outboundSeq"] = outbound_seq
    return out
