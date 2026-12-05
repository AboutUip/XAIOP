"""Shared seat fixture. Same cases.json as Node, Java, and Go."""

import json
from pathlib import Path

import pytest

from xaiop.annotation_span import AnnotationSpan
from xaiop.byte_parse import DROP
from xaiop.control.resume_log import ResumeWireLog
from xaiop.control.control import encode_slice_frame
from xaiop.seat import SeatError, XaiopSession

CASES = json.loads(
    (Path(__file__).resolve().parents[2] / "conformance" / "seat" / "cases.json").read_text(encoding="utf-8")
)


def _session(item):
    errors = []

    def on_error(err):
        errors.append(err.code)

    span = item.get("span")
    span_fn = None
    if span == "null":
        span_fn = lambda _ann, _view: None
    elif span == "keep":
        span_fn = lambda _ann, _view: AnnotationSpan.KEEP
    elif span == "remount":
        span_fn = lambda _ann, _view: {"a": {"replaced": True}, "keep": 3}
    session = XaiopSession(
        seats=item.get("seats") is True,
        session_id="sess",
        mode=item.get("mode") or "cross",
        quantum_lines=item.get("quantumLines", 32),
        max_hold_lines=item.get("maxHoldLines", 32),
        epoch=item.get("epoch", 0),
        symbol_keys=item.get("symbolKeys") is True,
        on_decide=_decide(item),
        on_seat_error=on_error,
        annotation_span=span_fn,
    )
    limits = []
    socket_hits = []
    seat_hits = []
    if item.get("socketBudget"):
        session.socket_budget(item["socketBudget"])
        session.on_socket_budget(lambda *_a, **_k: socket_hits.append(1))
    session.spine.on_budget(lambda *_a, **_k: seat_hits.append(1))
    resume_log = ResumeWireLog() if item.get("resumeLog") else None
    if resume_log is not None:
        session.set_resume_log(resume_log)
    if item.get("sessionHello"):
        session.ingest(session.hello_frame())
    session.spine.on_limit(lambda *_a, **_k: limits.append(1))
    return session, errors, limits, socket_hits, seat_hits, resume_log


def _decide(item):
    raw_drop = item.get("decideDrop")
    inject = item.get("decideInject") is True
    if not raw_drop and not inject:
        return None

    def hook(ctx):
        if not isinstance(ctx, dict) or ctx.get("when") != "line":
            return None
        if raw_drop and ctx.get("raw") == raw_drop:
            return DROP
        if inject and ctx.get("raw") == "INJECT":
            return (
                '#!xaiop/slice/v1\n{"op":"seq","sessionId":"sess","id":"b","seq":1}\n'
                ">\nm:9\n.\n"
            )
        return None

    return hook


def _apply(session, errors, item, job, socket_hits, seat_hits, resume_log, limits):
    budget_hits = []
    for step in item.get("steps") or []:
        if "slice" in step:
            body = {"sessionId": session.session_id, **step["slice"]}
            session.ingest(encode_slice_frame(body))
        if "text" in step:
            session.ingest(step["text"])
        if step.get("finish"):
            session.finish()
        if step.get("close"):
            session.close()
        if step.get("transport") == "down":
            session.transport_down()
        if step.get("transport") == "up":
            session.transport_up()
        if "lanes" in step:
            try:
                session.lanes(step["lanes"])
            except SeatError as err:
                errors.append(err.code)
        if "openSlice" in step:
            spec = step["openSlice"]
            try:
                session.open_slice(
                    path=spec.get("path"),
                    parent=spec.get("parent"),
                    role=spec.get("role") or "producer",
                    mode=spec.get("mode"),
                    id=spec.get("id"),
                    root=spec.get("root"),
                    streamProcessing=spec.get("streamProcessing", True),
                    quantumLines=spec.get("quantumLines"),
                    mount=spec.get("mount") is True,
                )
            except SeatError as err:
                errors.append(err.code)
        if "take" in step:
            wire = session.take_outbound().replace(": ", ":")
            if step["take"].get("empty"):
                assert wire == ""
            if step["take"].get("omits"):
                assert step["take"]["omits"] not in wire
            for needle in step["take"].get("has") or []:
                assert needle in wire
            at = 0
            for part in step["take"].get("order") or []:
                found = wire.find(part, at)
                assert found >= at
                at = found + len(part)
        if "writePhase" in step:
            spec = step["writePhase"]
            session.seat(spec.get("path") or [], spec.get("parent") or []).write_phase(spec["value"])
        if "write" in step:
            spec = step["write"]
            try:
                session.seat(spec["path"], spec.get("parent") or []).write(spec["text"])
            except SeatError as err:
                errors.append(err.code)
        if "treeLimit" in step:
            session.spine.tree_limit(step["treeLimit"])
        if "watch" in step:
            target = session.seat(step["watch"]["seat"]) if step["watch"].get("seat") else session.spine
            target.watch(step["watch"]["path"])
        if "budget" in step:
            target = session.seat(step["budget"]["seat"]) if step["budget"].get("seat") else session.spine
            target.budget(step["budget"]["n"])
            key = json.dumps(step["budget"].get("seat") or [])
            target.on_budget(lambda *_a, key=key: budget_hits.append(key))
        if "budgetHits" in step:
            key = json.dumps(step["budgetHits"].get("seat") or [])
            assert budget_hits.count(key) == step["budgetHits"]["n"]
        if "bufferLength" in step:
            target = session.seat(step["bufferLength"]["seat"]) if step["bufferLength"].get("seat") else session.spine
            assert target.buffer_length() == step["bufferLength"]["n"]
        if "phaseCount" in step:
            seat = session.seat(step["phaseCount"]["seat"], step["phaseCount"].get("parent") or [])
            assert seat.phase_events() == step["phaseCount"]["n"]
        if "sameRef" in step:
            first = session.value()
            second = session.value()
            for seg in step["sameRef"]:
                first = first[seg]
                second = second[seg]
            assert first is second
        if "compact" in step:
            target = session.seat(step["compact"]["seat"]) if step["compact"].get("seat") else session.spine
            target.compact(step["compact"].get("dropHistory", True) is not False)
        if "join" in step:
            spec = step["join"]
            job["job"] = session.join(spec["paths"], spec.get("logSeq", 1), spec.get("requirePresent", False))
        if "error" in step:
            assert step["error"] in errors
        if step.get("quiet"):
            assert errors == []
        if "spine" in step:
            if "state" in step["spine"]:
                assert session.spine.state == step["spine"]["state"]
            if "reason" in step["spine"]:
                assert session.spine.reason == step["spine"]["reason"]
            if "logSeq" in step["spine"]:
                assert session.spine.log_seq == step["spine"]["logSeq"]
            if "value" in step["spine"]:
                assert session.spine.value() == step["spine"]["value"]
        if "seat" in step:
            seat = session.seat(step["seat"]["path"], step["seat"].get("parent") or [])
            assert seat is not None
            if "state" in step["seat"]:
                assert seat.state == step["seat"]["state"]
            if "reason" in step["seat"]:
                assert seat.reason == step["seat"]["reason"]
            if "logSeq" in step["seat"]:
                assert seat.log_seq == step["seat"]["logSeq"]
            if "epoch" in step["seat"]:
                assert seat.trace()["epoch"] == step["seat"]["epoch"]
            if "transport" in step["seat"]:
                assert seat.transport == step["seat"]["transport"]
            if "value" in step["seat"]:
                assert seat.value() == step["seat"]["value"]
        if "seatMissing" in step:
            assert session.seat(step["seatMissing"]) is None
        if "joinStatus" in step:
            assert job["job"]["status"] == step["joinStatus"]
        if "joinCode" in step:
            assert job["job"]["code"] == step["joinCode"]
        if "sessionValue" in step:
            assert session.value() == step["sessionValue"]
        if "socketHits" in step:
            assert len(socket_hits) == step["socketHits"]
        if "seatHits" in step:
            assert len(seat_hits) == step["seatHits"]
        if "seatHitsMin" in step:
            assert len(seat_hits) >= step["seatHitsMin"]
        if step.get("eventsEmpty"):
            assert session.spine.events() == []
        if step.get("limitQuiet"):
            assert limits == []
        if step.get("escapeEmpty"):
            assert session.spine.escape_paths() == []
        if "escapeHas" in step:
            assert step["escapeHas"] in session.spine.escape_paths()
        if "escapeOmits" in step:
            assert step["escapeOmits"] not in session.spine.escape_paths()
        if "resumeAfter" in step and resume_log is not None:
            spec = step["resumeAfter"]
            wire = resume_log.wires_after(
                spec["fromSeq"],
                {
                    "sessionId": session.session_id,
                    "path": spec.get("path") or [],
                    "parent": spec.get("parent") or [],
                    "id": spec.get("id") or "",
                },
            )
            if spec.get("omits"):
                assert spec["omits"] not in wire
            for needle in spec.get("has") or []:
                assert needle in wire
        if "joinValue" in step:
            assert job["job"]["result"][step["joinValue"]["index"]]["value"] == step["joinValue"]["value"]
        if "valueOmits" in step:
            assert step["valueOmits"] not in (session.value() or {})


@pytest.mark.parametrize("item", CASES, ids=[item["name"] for item in CASES])
def test_seat_case(item):
    if "open" in item:
        session = _session(item)[0]
        with pytest.raises(SeatError) as caught:
            session.open_slice(path=item["open"]["path"], role=item["open"]["role"])
        assert caught.value.code == item["error"]
        return
    if "join" in item and "steps" not in item:
        session = _session(item)[0]
        spec = item["join"]
        if "error" in item:
            with pytest.raises(SeatError) as caught:
                session.join(spec["paths"], spec.get("logSeq", 1), spec.get("requirePresent", False))
            assert caught.value.code == item["error"]
            return
        job = session.join(spec["paths"], spec.get("logSeq", 1), spec.get("requirePresent", False))
        if "joinStatus" in item:
            assert job["status"] == item["joinStatus"]
        if "joinCode" in item:
            assert job["code"] == item["joinCode"]
        return
    if "openWrite" in item:
        session = _session(item)[0]
        session.ingest(session.hello_frame())
        writes = item["openWrite"] if isinstance(item["openWrite"], list) else [item["openWrite"]]
        for write in writes:
            seat = session.open_slice(path=write["path"], id=write["id"], role="producer", quantum_lines=item.get("quantumLines"))
            seat.write(write["text"])
        wire = session.take_outbound().replace(": ", ":")
        if "outboundOmits" in item:
            assert item["outboundOmits"] not in wire
        for needle in item.get("outboundHas") or []:
            assert needle in wire
        return
    session, errors, limits, socket_hits, seat_hits, resume_log = _session(item)
    if "expectCapabilitiesOmits" in item:
        assert item["expectCapabilitiesOmits"] not in session.capabilities()
    _apply(session, errors, item, {}, socket_hits, seat_hits, resume_log, limits)
    if any(step.get("limitNotified") for step in item.get("steps") or []):
        assert limits
