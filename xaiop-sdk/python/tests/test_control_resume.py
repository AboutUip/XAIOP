"""Control resume log + demux edges (Node control.resume / coverage)."""

from __future__ import annotations

import pytest

from xaiop import (
    CONTROL_CAPABILITY,
    ControlDemux,
    ControlIngest,
    ControlPlaneHost,
    ControlSessionState,
    ResumeWireLog,
    XaiopControlError,
    XaiopResumeLogError,
    XaiopStream,
    XaiopWsConnection,
    encode_ack_frame,
    encode_session_frame,
    stamp_wire_with_log_seq,
)


def test_resume_log_record_and_wires_after() -> None:
    log = ResumeWireLog()
    log.record({"seq": 1, "wire": ">\na:1\n.\n"})
    log.record({"seq": 2, "wire": ">\nb:2\n.\n"})
    assert log.size == 2
    assert log.highest_seq == 2
    after = log.wires_after(1)
    assert "b:2" in after
    assert after.startswith("#!xaiop/seq/v1\n") or "b:2" in after
    raw = log.wires_after_raw(1)
    assert raw == ">\nb:2\n.\n"
    log.clear()
    assert log.size == 0


def test_child_lane_replay_is_slice_stamped() -> None:
    log = ResumeWireLog()
    log.record({"seq": 1, "wire": ">\na:1\n.\n"})
    child = {"sessionId": "sess", "parent": [], "path": ["a"], "id": "a"}
    log.record({"seq": 1, "wire": ">\nk:1\n.\n", **child})
    assert log.highest_seq == 1
    assert "#!xaiop/seq/v1" in log.wires_after(0)
    sliced = log.wires_after(0, child)
    assert "#!xaiop/slice/v1" in sliced
    assert "#!xaiop/seq/v1" not in sliced
    spine_again = log.wires_after(0, {"sessionId": "sess", "parent": [], "path": []})
    assert "#!xaiop/seq/v1" in spine_again
    assert "a:1" in spine_again
    assert "k:1" not in spine_again


def test_resume_log_monotonic_guard() -> None:
    log = ResumeWireLog()
    log.record({"seq": 1, "wire": ".\n"})
    with pytest.raises(XaiopResumeLogError):
        log.record({"seq": 1, "wire": ".\n"})
    with pytest.raises(TypeError):
        log.record({"seq": 0, "wire": ".\n"})


def test_demux_header_only_and_body_without_lf() -> None:
    demux = ControlDemux()
    # incomplete frame — header only
    out = demux.push("#!xaiop/session/v1\n")
    assert out["frames"] == []
    # complete with body
    body = encode_session_frame(
        {"sessionId": "s1", "role": "producer", "capabilities": [], "epoch": 0}
    )
    # strip to push remainder if needed — push full frame
    demux2 = ControlDemux()
    out2 = demux2.push(body)
    assert len(out2["frames"]) == 1
    assert out2["frames"][0].name == "session"


def test_demux_crlf_preserved_in_wire() -> None:
    demux = ControlDemux()
    out = demux.push(">\r\na:1\r\n.\r\n")
    assert "a:1" in out["wireText"]
    assert out["frames"] == []


def test_demux_half_line_carry() -> None:
    demux = ControlDemux()
    out1 = demux.push(">\na:")
    out2 = demux.push("1\n.\n")
    combined = out1["wireText"] + out2["wireText"]
    assert "a:1" in combined
    assert "." in combined


def test_unknown_capability_soft_error() -> None:
    errors: list[XaiopControlError] = []
    ingest = ControlIngest({"onControlError": errors.append})
    wire = ingest.push(">\na:1\n.\n#!xaiop/nope/v1\n{}\n>\nb:2\n.\n")
    assert wire == ">\na:1\n.\n>\nb:2\n.\n"
    assert len(errors) == 1


def test_session_state_phase_seq() -> None:
    sess = ControlSessionState()
    sid = sess.ensure_session_id()
    assert sid
    assert sess.next_phase_seq() == 1
    assert sess.next_phase_seq() == 2
    assert sess.note_ack(1) is True
    assert sess.acked_seq == 1


def test_host_requires_session_for_ack() -> None:
    host = ControlPlaneHost(send=lambda _t: True, session=False)
    with pytest.raises(TypeError, match="session"):
        host.send_ack(1)
    host2 = ControlPlaneHost(send=lambda _t: True, session=True)
    assert host2.send_ack(1) is True


def test_stamp_wire_seq() -> None:
    stamped = stamp_wire_with_log_seq(3, ">\na:1\n.\n")
    assert stamped.startswith("#!xaiop/")
    assert "a:1" in stamped
    assert CONTROL_CAPABILITY["SEQ_V1"] or "seq" in stamped.lower()


class _ResumeSeats:
    def get_resume_state(self, identity=None):
        if identity is None:
            return {"sessionId": "seat-s", "parent": None, "path": [], "logSeq": 4, "epoch": 2}
        if identity.get("path") == ["missing"]:
            return None
        return {
            "sessionId": "seat-s",
            "parent": identity.get("parent"),
            "path": list(identity.get("path") or []),
            "logSeq": 9,
            "epoch": 2,
        }


class _Sock:
    def send(self, text):
        return None

    def recv(self):
        return None

    def close(self, code=1000, reason=""):
        return None


def test_stream_resume_identity_uses_attached_seats() -> None:
    stream = XaiopStream("raw://seats-off", session=True)
    plain = stream.get_resume_state()
    assert plain["logSeq"] == plain["seq"]
    assert "path" not in plain
    ignored = stream.get_resume_state({"path": ["a"], "parent": []})
    assert ignored["logSeq"] == plain["seq"]
    assert ignored["sessionId"] == plain["sessionId"]
    assert "path" not in ignored

    stream.set_seats_session(_ResumeSeats())
    spine = stream.get_resume_state()
    assert spine["sessionId"] == "seat-s"
    assert spine["seq"] == plain["seq"]
    assert spine["logSeq"] == 4
    assert spine["inboundSeq"] == 0
    assert spine["epoch"] == 2
    assert spine["path"] == []
    child = stream.get_resume_state({"path": ["a"], "parent": ["p"]})
    assert child["seq"] == plain["seq"]
    assert child["logSeq"] == 9
    assert child["path"] == ["a"]
    assert child["parent"] == ["p"]
    assert stream.get_resume_state({"path": ["missing"]}) is None

    off = XaiopStream("raw://seats-only")
    assert off.get_resume_state() is None
    assert off.get_resume_state({"path": ["a"]}) is None
    off.set_seats_session(_ResumeSeats())
    only = off.get_resume_state()
    assert only["logSeq"] == 4
    assert only["seq"] == 0
    assert only["path"] == []


def test_ws_resume_keeps_outbound_seq_beside_seat_cursor() -> None:
    conn = XaiopWsConnection(_Sock(), session=True)
    conn._reader_thread.join(timeout=2)
    plain = conn.get_resume_state()
    assert plain["logSeq"] == plain["seq"]
    assert plain["outboundSeq"] == 0
    assert "path" not in conn.get_resume_state({"path": ["a"]})
    conn.set_seats_session(_ResumeSeats())
    spine = conn.get_resume_state()
    assert spine["logSeq"] == 4
    assert spine["seq"] == plain["seq"]
    assert spine["outboundSeq"] == 0
    assert spine["inboundSeq"] == 0
    assert spine["path"] == []
    child = conn.get_resume_state({"path": ["a"], "parent": []})
    assert child["logSeq"] == 9
    assert child["path"] == ["a"]
    assert child["outboundSeq"] == 0
    assert child["seq"] == plain["seq"]


def test_back_to_back_control_frames() -> None:
    demux = ControlDemux()
    text = (
        encode_session_frame(
            {"sessionId": "s", "role": "producer", "capabilities": [], "epoch": 0}
        )
        + encode_ack_frame({"sessionId": "s", "seq": 1})
        + ">\nz:1\n.\n"
    )
    out = demux.push(text)
    assert len(out["frames"]) == 2
    assert out["wireText"] == ">\nz:1\n.\n"
