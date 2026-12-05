import json

from xaiop import SEAT_CAPABILITY, AnnotationSpan, SeatError, XaiopSession
from xaiop.control import encode_seq_frame, encode_slice_frame


def consumer():
    errors = []
    session = XaiopSession(seats=True, session_id="sess", on_seat_error=lambda err: errors.append(err.code))
    session.ingest(session.hello_frame())
    return session, errors


def hello(session, ident, path, **extra):
    body = {
        "op": "hello",
        "sessionId": session.session_id,
        "id": ident,
        "path": path,
        "parent": None,
        "role": "producer",
        "epoch": 0,
        "endpointToken": f"tok-{ident}",
    }
    body.update(extra)
    return encode_slice_frame(body)


def seq(session, ident, n):
    return encode_slice_frame({"op": "seq", "sessionId": session.session_id, "id": ident, "seq": n})


def test_classic_mode_does_not_advertise_slice():
    session = XaiopSession()
    assert SEAT_CAPABILITY not in session.capabilities()


def test_spine_phase_closes_steady():
    session, _errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\nk:ab\n.\n")
    assert session.spine.state == "steady"
    assert session.spine.log_seq == 1
    assert session.spine.value() == {"k": "ab"}


def test_seq_gap_does_not_apply_the_phase():
    session, errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 3))
    session.ingest(">\nk:ab\n.\n")
    assert "SLICE_SEQ_GAP" in errors
    assert session.spine.log_seq == 0


def test_duplicate_hello_and_conflict():
    session, errors = consumer()
    frame = hello(session, "a", ["p1"])
    session.ingest(frame)
    session.ingest(frame)
    session.ingest(hello(session, "a", ["p2"]))
    assert "SLICE_HELLO_CONFLICT" in errors
    assert session.seat(["p1"]).path == ["p1"]
    assert session.seat(["p2"]) is None


def test_prefix_path_is_rejected():
    session, errors = consumer()
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(hello(session, "b", ["a", "b"]))
    assert "SEAT_PATH_CONFLICT" in errors


def test_join_waits_then_latches():
    session, _errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(hello(session, "a", ["p1"]))
    session.ingest(hello(session, "b", ["p2"]))
    job = session.join([["p1"], ["p2"]], 1)
    assert job["status"] == "pending"
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1\n.\n")
    assert job["status"] == "pending"
    session.ingest(seq(session, "b", 1))
    session.ingest(">\nm:2\n.\n")
    assert job["status"] == "satisfied"
    result = job["result"]
    session.ingest(seq(session, "a", 2))
    session.ingest(">\nk:9\n.\n")
    assert job["status"] == "satisfied"
    assert result[0]["value"]["k"] == 1


def test_join_cut_zero_is_rejected():
    session = XaiopSession(seats=True)
    try:
        session.join([["a"]], 0)
    except SeatError as err:
        assert err.code == "JOIN_CUT_INVALID"
    else:
        raise AssertionError("expected JOIN_CUT_INVALID")


def test_slice_before_session_hello_is_refused():
    errors = []
    session = XaiopSession(seats=True, on_seat_error=lambda err: errors.append(err.code))
    session.ingest(hello(session, "a", ["p1"]))
    assert "SLICE_NO_SESSION" in errors


def test_unknown_op_keeps_the_binding():
    session, errors = consumer()
    session.ingest(hello(session, "a", ["p1"]))
    session.ingest(encode_slice_frame({"op": "nope", "sessionId": session.session_id, "id": "a"}))
    assert "SLICE_UNKNOWN_OP" in errors
    assert session.seat(["p1"]).state == "partial"


def test_child_role_duplex_is_rejected():
    session = XaiopSession(seats=True)
    try:
        session.open_slice(path=["a"], role="duplex")
    except SeatError as err:
        assert err.code == "SLICE_ROLE_INVALID"
    else:
        raise AssertionError("expected SLICE_ROLE_INVALID")


def test_quantum_yields_between_two_ready_slices():
    session = XaiopSession(seats=True, mode="cross", quantum_lines=2)
    session.ingest(session.hello_frame())
    a = session.open_slice(path=["a"], id="a", role="producer", quantum_lines=2)
    b = session.open_slice(path=["b"], id="b", role="producer", quantum_lines=2)
    a.write("k:1\nk:2\nk:3\n.\n")
    b.write("m:1\nm:2\nm:3\n.\n")
    wire = session.take_outbound()
    assert wire.count("yield") >= 1
    assert '"id": "a"' in wire or '"id":"a"' in wire
    assert '"id": "b"' in wire or '"id":"b"' in wire


def test_single_ready_slice_does_not_yield():
    session = XaiopSession(seats=True, mode="cross", quantum_lines=1)
    session.ingest(session.hello_frame())
    a = session.open_slice(path=["a"], id="a", role="producer")
    a.write("k:1\nk:2\n.\n")
    wire = session.take_outbound()
    assert "yield" not in wire


def test_resume_ahead_is_refused():
    session, errors = consumer()
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(
        encode_slice_frame(
            {
                "op": "resume",
                "sessionId": session.session_id,
                "id": "a",
                "fromSeq": 4,
                "epoch": 0,
                "path": ["a"],
                "parent": None,
            }
        )
    )
    assert "SLICE_RESUME_FUTURE" in errors
    assert session.seat(["a"]).state == "partial"


def test_decide_drops_a_line_before_demux():
    from xaiop.byte_parse import DROP

    lines = []

    def decide(ctx):
        if ctx.get("when") != "line":
            return None
        lines.append(ctx.get("raw"))
        if ctx.get("raw") == "skip:1":
            return DROP
        return None

    session = XaiopSession(seats=True, session_id="sess", on_decide=decide)
    session.ingest(session.hello_frame())
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\nk:ab\nskip:1\n.\n")
    assert session.spine.log_seq == 1
    assert session.spine.value() == {"k": "ab"}
    assert len(lines) >= 4


def test_spine_at_into_an_attached_seat_is_dropped():
    session, errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n>a\n<\nkeep:1\n.\n")
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nm:2\n.\n")
    session.ingest(seq(session, "spine", 2))
    session.ingest(">\n@a\nz:9\nkeep:2\n.\n")
    assert "SEAT_SPINE_INTRUSION" in errors
    assert session.seat(["a"]).value() == {"m": 2}
    assert session.spine.value()["keep"] == 2
    assert session.spine.value()["z"] == 9


def test_binding_frame_inside_a_half_line_aborts_only_that_seat():
    session, errors = consumer()
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(hello(session, "b", ["b"]))
    session.ingest(seq(session, "b", 1))
    session.ingest(">\nm:2\n.\n")
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1")
    session.ingest(encode_slice_frame({"op": "yield", "sessionId": session.session_id, "id": "a"}))
    assert "SLICE_FRAME_SPLIT" in errors
    assert session.seat(["a"]).state == "absent"
    assert session.seat(["b"]).log_seq == 1
    assert session.seat(["b"]).value() == {"m": 2}


def test_resume_state_without_identity_is_the_spine():
    session, _errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\nk:1\n.\n")
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nm:2\n.\n")
    assert session.get_resume_state()["logSeq"] == 1
    assert session.get_resume_state()["path"] == []
    assert session.get_resume_state({"path": ["a"]})["path"] == ["a"]
    from xaiop.control.resume_log import ResumeWireLog

    log = ResumeWireLog()
    log.record({"seq": 1, "wire": ">\na:1\n.\n"})
    child = {"sessionId": "sess", "parent": [], "path": ["a"], "id": "a"}
    log.record({"seq": 1, "wire": ">\nk:1\n.\n", **child})
    assert log.highest_seq == 1
    assert "seq/v1" in log.wires_after(0)
    sliced = log.wires_after(0, child)
    assert "slice/v1" in sliced
    assert "seq/v1" not in sliced


def test_early_slice_stays_orphan_until_spine_names_it():
    session, _errors = consumer()
    session.ingest(hello(session, "a", ["p1"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1\n.\n")
    assert session.seat(["p1"]).state == "partial"
    assert session.seat(["p1"]).reason == "orphan"
    assert session.seat(["p1"]).value() == {"k": 1}
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n>p1\n<\n.\n")
    assert session.seat(["p1"]).state == "steady"
    assert session.value()["p1"]["k"] == 1


def test_projection_leaves_when_the_next_phase_omits_it():
    session, _errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n#p1\nk:aa\n.\n")
    assert session.seat(["p1"]).reason == "projected"
    session.ingest(seq(session, "spine", 2))
    session.ingest(">\nz:1\n.\n")
    assert session.seat(["p1"]).state == "absent"
    assert session.seat(["p1"]).reason == "left"


def test_cross_socket_down_keeps_state_and_a_latched_join():
    session, _errors = consumer()
    session.ingest(hello(session, "a", ["a"]))
    session.open_slice(path=["b"], id="b", mode="split", role="producer")
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1\n.\n")
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n>a\n<\n.\n")
    job = session.join([["a"]], 1)
    assert job["status"] == "satisfied"
    session.transport_down()
    assert session.seat(["a"]).transport == "down"
    assert session.seat(["a"]).state == "steady"
    assert job["status"] == "satisfied"
    assert session.seat(["b"]).transport == "up"
    session.transport_up()
    assert session.seat(["a"]).transport == "up"


def test_replacing_an_attached_graft_is_reported_and_restored():
    session, errors = consumer()
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1\n.\n")
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n>a\n<\n.\n")
    tree = session.value()
    tree["a"] = {"replaced": True}
    session.ingest(seq(session, "spine", 2))
    session.ingest(">\nkeep:2\n.\n")
    assert "SEAT_SPAN_COVERS_GRAFT" in errors
    assert session.value()["a"]["k"] == 1
    assert session.seat(["a"]).state == "steady"


def test_parent_cycle_is_rejected():
    session = XaiopSession(seats=True)
    session.open_slice(path=["a"], parent=["b"], role="producer")
    try:
        session.open_slice(path=["b"], parent=["a"], role="producer")
    except SeatError as err:
        assert err.code == "SLICE_PARENT_CYCLE"
    else:
        raise AssertionError("expected SLICE_PARENT_CYCLE")


def test_shell_keys_remain_visible_beside_the_child():
    session, _errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n>a\nshell:1\n<\n.\n")
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:2\n.\n")
    assert session.value()["a"]["shell"] == 1
    assert session.value()["a"]["k"] == 2
    assert session.seat(["a"]).value() == {"k": 2}


def test_epoch_continues_after_leave_and_resets_after_abort():
    session, errors = consumer()
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1\n.\n")
    session.ingest(hello(session, "a", ["a"], epoch=2))
    assert "SLICE_HELLO_CONFLICT" in errors
    assert session.seat(["a"]).trace()["epoch"] == 0
    session.seat(["a"]).leave()
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "a", 2))
    session.ingest(">\nk:2\n.\n")
    assert session.seat(["a"]).log_seq == 2
    session.seat(["a"]).abort("stop")
    session.ingest(hello(session, "a", ["a"], epoch=3))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:3\n.\n")
    assert session.seat(["a"]).log_seq == 1
    assert session.seat(["a"]).trace()["epoch"] == 3


def test_deleted_path_is_lost_and_wrong_root_stays_partial():
    session, errors = consumer()
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1\n.\n")
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n>a\n<\n.\n")
    assert session.seat(["a"]).state == "steady"
    session.ingest(seq(session, "spine", 2))
    session.ingest(">\n&a\n.\n")
    assert session.seat(["a"]).reason == "path-lost"
    assert session.seat(["a"]).state == "partial"
    assert session.seat(["a"]).value() == {"k": 1}
    session.ingest(hello(session, "b", ["b"], root="array"))
    session.ingest(seq(session, "b", 1))
    session.ingest("-\n:1\n.\n")
    session.ingest(seq(session, "spine", 3))
    session.ingest(">\n>b\n<\n.\n")
    assert "SEAT_ROOT_MISMATCH" in errors
    assert session.seat(["b"]).reason == "root-mismatch"
    assert session.seat(["b"]).state == "partial"


def test_empty_placeholder_keeps_identity_and_reattaches():
    session, _errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n>a\n<\n.\n")
    held = session.value()["a"]
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1\n.\n")
    assert session.value()["a"] is held
    assert held == {"k": 1}
    session.ingest(seq(session, "spine", 2))
    session.ingest(">\n&a\n.\n")
    session.ingest(seq(session, "spine", 3))
    session.ingest(">\n>a\n<\n.\n")
    assert session.seat(["a"]).state == "steady"
    assert session.seat(["a"]).log_seq == 1
    assert session.seat(["a"]).value() == {"k": 1}


def test_array_seat_attaches_on_empty_array():
    session, _errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(hello(session, "b", ["b"], root="array"))
    session.ingest(seq(session, "b", 1))
    session.ingest("-\n:1\n.\n")
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n>b-\n<\n.\n")
    assert session.seat(["b"]).state == "steady"
    assert session.value()["b"] == [1]


def test_broadcast_writes_outside_and_skips_seat_only():
    session, errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\n>box\nk:1\n<\n.\n")
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n>keep\n>box\nk:1\n<\n<\n>a\n<\n.\n")
    session.ingest(seq(session, "spine", 2))
    session.ingest("!box\nk:9\n.\n")
    assert session.value()["keep"]["box"]["k"] == 9
    assert session.value()["a"]["box"]["k"] == 1
    session.ingest(seq(session, "spine", 3))
    session.ingest(">\n&keep\n.\n")
    session.ingest(seq(session, "spine", 4))
    session.ingest("!box\nk:8\n.\n")
    assert session.value()["a"]["box"]["k"] == 1
    assert "keep" not in session.value()
    assert "SEAT_SPINE_INTRUSION" not in errors


def test_empty_and_duplicate_projection_names():
    session, errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n#\nk:1\n#p\n#p\n.\n")
    assert "PROJECTION_NAME_EMPTY" in errors
    assert "PROJECTION_NAME_DUP" in errors
    assert session.seat(["p"]).reason == "projected"
    assert session.seat(["p2"]) is None
    assert session.spine.value() == {"k": 1}


def test_empty_phase_is_none_and_open_phase_does_not_join():
    session, _errors = consumer()
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(".\n")
    assert session.seat(["a"]).log_seq == 1
    assert session.seat(["a"]).value() is None
    nulled = session.join([["a"]], 1)
    assert nulled["status"] == "satisfied"
    assert nulled["result"][0]["value"] is None
    session.ingest(hello(session, "b", ["b"]))
    session.ingest(seq(session, "b", 1))
    session.ingest(">\nk:1\n")
    job = session.join([["b"]], 1)
    assert session.seat(["b"]).log_seq == 0
    assert job["status"] == "pending"
    session.ingest(".\n")
    assert job["status"] == "satisfied"
    assert job["result"][0]["value"]["k"] == 1


def test_finish_tail_allocates_log_seq():
    session, _errors = consumer()
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1\n")
    assert session.seat(["a"]).log_seq == 0
    session.finish()
    assert session.seat(["a"]).log_seq == 1
    assert session.seat(["a"]).value()["k"] == 1


def test_quantum_zero_yields_at_max_hold():
    session = XaiopSession(seats=True, mode="cross", quantum_lines=0, max_hold_lines=2)
    session.ingest(session.hello_frame())
    a = session.open_slice(path=["a"], id="a", role="producer", quantum_lines=0)
    b = session.open_slice(path=["b"], id="b", role="producer", quantum_lines=0)
    a.write("k:1\nk:2\nk:3\n.\n")
    b.write("m:1\nm:2\nm:3\n.\n")
    wire = session.take_outbound()
    assert wire.count("yield") >= 1


def test_snapshot_seeds_only_when_seq_matches_resume():
    session, errors = consumer()
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(encode_slice_frame({
        "op": "resume", "sessionId": session.session_id, "id": "a",
        "fromSeq": 0, "epoch": 0, "path": ["a"], "parent": None,
    }))
    session.ingest(encode_slice_frame({
        "op": "snapshot", "sessionId": session.session_id, "id": "a", "seq": 2, "tree": {"k": 9},
    }))
    assert "SLICE_RESUME_MISMATCH" in errors
    assert session.seat(["a"]).log_seq == 0
    assert session.seat(["a"]).value() is None
    session.ingest(encode_slice_frame({
        "op": "snapshot", "sessionId": session.session_id, "id": "a", "seq": 0, "tree": {"k": 1},
    }))
    assert session.seat(["a"]).value() == {"k": 1}
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:2\n.\n")
    session.ingest(encode_slice_frame({
        "op": "resume", "sessionId": session.session_id, "id": "a",
        "fromSeq": 1, "epoch": 0, "path": ["a"], "parent": None,
    }))
    session.ingest(encode_slice_frame({
        "op": "snapshot", "sessionId": session.session_id, "id": "a", "seq": 1, "tree": {"k": 8},
    }))
    assert session.seat(["a"]).value()["k"] == 2
    assert session.seat(["a"]).log_seq == 1


def test_child_hello_before_parent_stays_parent_absent():
    session, _errors = consumer()
    session.ingest(hello(session, "child", ["a", "b"], parent=["a"]))
    assert session.seat(["a", "b"], ["a"]).reason == "parent-absent"
    assert session.seat(["a", "b"], ["a"]).state == "partial"
    session.ingest(hello(session, "a", ["a"]))
    assert session.seat(["a", "b"], ["a"]).reason == "hello"
    assert session.seat(["a"]).reason == "hello"


def test_inner_hash_is_a_nested_projection():
    session, _errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n#outer\nk:1\n>box\n#inner\nm:2\n<\n.\n")
    assert session.seat(["outer"]).reason == "projected"
    assert session.seat(["outer", "inner"], ["outer"]).reason == "projected"
    assert "outer" not in session.value()
    assert "inner" not in session.value()
    assert session.spine.value()["box"]["m"] == 2


def test_ack_dropped_dot_compact_and_child_delete():
    from xaiop.byte_parse import DROP

    session, errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(encode_seq_frame(1))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\nkeep:1\n>a\n<\n.\n")
    assert "SLICE_SEQ_DOUBLE" in errors
    assert session.spine.log_seq == 1
    session.ingest(encode_slice_frame({
        "op": "ack", "sessionId": session.session_id, "id": "spine", "seq": 9,
    }))
    assert "SLICE_ACK_AHEAD" in errors
    assert session.spine.log_seq == 1
    session.spine.compact(drop_history=True)
    assert session.spine.log_seq == 1
    assert session.spine.value()["keep"] == 1
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nm:1\nn:2\n.\n")
    session.ingest(seq(session, "a", 2))
    session.ingest("&m\n.\n")
    assert "m" not in session.seat(["a"]).value()
    assert session.seat(["a"]).value()["n"] == 2
    assert session.spine.value()["keep"] == 1
    assert session.seat(["a"]).log_seq == 2

    def decide(ctx):
        if ctx.get("when") == "line" and ctx.get("raw") == ".":
            return DROP
        return None

    dropped = XaiopSession(seats=True, session_id="sess", on_decide=decide)
    dropped.ingest(dropped.hello_frame())
    dropped.ingest(hello(dropped, "spine", [], role="duplex"))
    dropped.ingest(seq(dropped, "spine", 1))
    dropped.ingest(">\nk:1\n.\n")
    assert dropped.spine.log_seq == 0


def test_slice_frames_wait_for_peer_capability():
    held = XaiopSession(seats=True)
    seat = held.open_slice(path=["a"], id="a", role="producer")
    seat.write("k:1\n.\n")
    assert held.take_outbound() == ""
    held.ingest(held.hello_frame())
    assert "k:1" in held.take_outbound()
    peer = XaiopSession()
    local = XaiopSession(seats=True)
    local.ingest(peer.hello_frame())
    try:
        local.open_slice(path=["a"], id="a", role="producer")
    except SeatError as err:
        assert err.code == "SLICE_PEER_CAPABILITY"
    else:
        raise AssertionError("expected SLICE_PEER_CAPABILITY")
    assert local.take_outbound() == ""


def test_trailing_cr_stays_with_the_following_lf():
    session = XaiopSession(seats=True, mode="cross", quantum_lines=1)
    session.ingest(session.hello_frame())
    a = session.open_slice(path=["a"], id="a", role="producer", quantum_lines=1)
    b = session.open_slice(path=["b"], id="b", role="producer", quantum_lines=1)
    a.write("k:1\r")
    b.write("m:1\n.\n")
    first = session.take_outbound()
    assert "k:1" not in first
    assert "m:1" in first
    a.write("\n.\n")
    second = session.take_outbound()
    assert "k:1\n.\n" in second
    a.write("k:a\\nb\n.\n")
    escaped = session.take_outbound()
    assert "k:a\\nb\n" in escaped


def test_spine_watch_omits_unwatched_seat():
    session, _errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(hello(session, "a", ["a"]))
    session.spine.watch(["keep"])
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\nkeep:1\n>a\n<\n.\n")
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nm:2\nn:3\n.\n")
    assert session.value()["keep"] == 1
    assert "a" not in session.value()
    assert session.seat(["a"]).value()["m"] == 2
    assert session.seat(["a"]).value()["n"] == 3
    session.seat(["a"]).watch(["m"])
    assert session.seat(["a"]).value()["m"] == 2
    assert "n" not in session.seat(["a"]).value()


def test_socket_budget_and_seat_budget_do_not_fire_each_other():
    session = XaiopSession(seats=True, session_id="sess")
    socket_hits = []
    seat_hits = []
    session.socket_budget(12)
    session.on_socket_budget(lambda _stats: socket_hits.append(1))
    session.spine.budget(100000)
    session.spine.on_budget(lambda _stats: seat_hits.append(1))
    session.ingest(session.hello_frame())
    assert len(socket_hits) == 1
    assert seat_hits == []

    other = XaiopSession(seats=True, session_id="sess")
    socket_hits2 = []
    seat_hits2 = []
    other.socket_budget(1000000)
    other.on_socket_budget(lambda _stats: socket_hits2.append(1))
    other.ingest(other.hello_frame())
    other.ingest(hello(other, "spine", [], role="duplex"))
    other.spine.budget(4)
    other.spine.on_budget(lambda _stats: seat_hits2.append(1))
    other.ingest(seq(other, "spine", 1))
    other.ingest(">\nk:1\n.\n")
    assert len(seat_hits2) >= 1
    assert socket_hits2 == []


def test_leave_fails_a_pending_join_and_leaves_a_satisfied_result():
    session, _errors = consumer()
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(hello(session, "b", ["b"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1\n.\n")
    done = session.join([["a"]], 1)
    assert done["status"] == "satisfied"
    latched = done["result"]
    waiting = session.join([["b"]], 1)
    assert waiting["status"] == "pending"
    session.seat(["b"]).leave()
    assert waiting["status"] == "failed"
    assert waiting["code"] == "JOIN_SEAT_LEFT"
    assert done["status"] == "satisfied"
    assert done["result"] is latched
    assert done["result"][0]["value"]["k"] == 1


def test_close_fails_a_join_that_is_still_pending():
    session = XaiopSession(seats=True)
    job = session.join([["missing"]], 1)
    assert job["status"] == "pending"
    session.close()
    assert job["status"] == "failed"
    assert job["code"] == "JOIN_SESSION_CLOSED"


def test_yield_frame_does_not_increase_log_seq_and_continuation_uses_open():
    session = XaiopSession(seats=True, mode="cross", quantum_lines=1)
    session.ingest(session.hello_frame())
    a = session.open_slice(path=["a"], id="a", role="producer", quantum_lines=1)
    b = session.open_slice(path=["b"], id="b", role="producer", quantum_lines=1)
    a.write(">\nk:1\nk:2\n.\n")
    b.write(">\nm:1\n.\n")
    wire = session.take_outbound()
    assert '"op":"yield"' in wire or '"op": "yield"' in wire
    ops = []
    for frame in wire.split("#!xaiop/slice/v1\n")[1:]:
        ops.append(json.loads(frame.split("\n", 1)[0]))
    a_ops = [body["op"] for body in ops if body.get("id") == "a"]
    assert a_ops.count("seq") == 1
    assert "yield" in a_ops
    assert a_ops.index("open") > a_ops.index("yield")
    assert a.log_seq == 1
    receiver = XaiopSession(seats=True, session_id="sess")
    receiver.ingest(receiver.hello_frame())
    receiver.ingest(hello(receiver, "a", ["a"]))
    receiver.ingest(hello(receiver, "b", ["b"]))
    receiver.ingest(wire)
    assert receiver.seat(["a"]).log_seq == 1
    assert receiver.seat(["a"]).value()["k"] == 2
    assert receiver.seat(["b"]).log_seq == 1


def test_kept_span_escapes_captured_keys_and_shares_live_pointers():
    calls = []

    def span(ann, _view):
        calls.append(ann)
        return AnnotationSpan.KEEP

    session = XaiopSession(seats=True, session_id="sess", annotation_span=span)
    session.ingest(session.hello_frame())
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\npre:1\n#outer\n>box\n#inner\n>m\nz:1\n<\n<\n.\n")
    assert calls == ["outer"]
    assert session.spine.value()["pre"] == 1
    assert "outer" not in (session.value() or {})
    outer = session.seat(["outer"])
    inner = session.seat(["outer", "inner"], ["outer"])
    assert outer.reason == "projected"
    assert inner.reason == "projected"
    assert outer.value()["box"] is session.spine.value()["box"]
    assert inner.value()["m"] is outer.value()["box"]["m"]
    assert inner.value()["m"]["z"] == 1
    escaped = session.spine.escape_paths()
    assert "box" in escaped
    assert "pre" not in escaped
    assert session.spine.state == "steady"


def test_no_user_span_does_not_escape_a_projection_region():
    session, _errors = consumer()
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\npre:1\n#p\nk:1\n.\n")
    assert session.seat(["p"]).reason == "projected"
    assert session.spine.escape_paths() == []
    assert session.spine.value()["k"] == 1
    assert "p" not in session.spine.value()


def test_span_handlers_run_in_order_and_the_first_decisive_return_wins():
    seen = []

    def first(_ann, _view):
        seen.append("a")
        return AnnotationSpan.KEEP

    def second(_ann, _view):
        seen.append("b")
        return {"hit": 2}

    def third(_ann, _view):
        seen.append("c")
        return {"hit": 3}

    session = XaiopSession(seats=True, session_id="sess", annotation_span=[first, second, third])
    session.ingest(session.hello_frame())
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n#x\nhit:0\n.\n")
    assert seen == ["a", "b"]
    assert session.spine.value()["hit"] == 2
    assert "hit" in session.spine.escape_paths()


def test_null_span_drops_the_region_and_a_later_omit_leaves_the_projection():
    drop = {"v": False}
    errors = []

    def span(_ann, _view):
        return None if drop["v"] else AnnotationSpan.KEEP

    session = XaiopSession(
        seats=True,
        session_id="sess",
        on_seat_error=lambda err: errors.append(err.code),
        annotation_span=span,
    )
    session.ingest(session.hello_frame())
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n#p\nk:1\nm:2\n.\n")
    assert session.seat(["p"]).reason == "projected"
    assert session.spine.value()["k"] == 1
    drop["v"] = True
    session.ingest(seq(session, "spine", 2))
    session.ingest(">\n#p\nk:1\nm:2\n.\n")
    assert session.seat(["p"]).state == "absent"
    assert session.seat(["p"]).reason == "left"
    assert "k" not in session.spine.value()
    assert "m" not in session.spine.value()
    assert session.spine.state == "steady"
    assert session.spine.escape_paths() == []
    assert "SEAT_SPAN_COVERS_GRAFT" not in errors


def test_null_span_keeps_an_attached_graft_and_drops_other_keys():
    errors = []
    session = XaiopSession(
        seats=True,
        session_id="sess",
        annotation_span=lambda _ann, _view: None,
        on_seat_error=lambda err: errors.append(err.code),
    )
    session.ingest(session.hello_frame())
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1\n.\n")
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n>a\n<\n.\n")
    assert session.seat(["a"]).state == "steady"
    session.ingest(seq(session, "spine", 2))
    session.ingest(">\n#note\ngone:1\n>a\nzz:9\n<\n.\n")
    assert "SEAT_SPAN_COVERS_GRAFT" in errors
    assert session.seat(["a"]).state == "steady"
    assert session.seat(["a"]).value() == {"k": 1}
    assert session.value()["a"]["k"] == 1
    assert "gone" not in session.value()
    assert session.spine.state == "steady"


def test_remount_span_ignores_graft_keys_and_plants_the_child_back():
    errors = []

    def span(_ann, _view):
        return {"a": {"replaced": True}, "keep": 3}

    session = XaiopSession(
        seats=True,
        session_id="sess",
        annotation_span=span,
        on_seat_error=lambda err: errors.append(err.code),
    )
    session.ingest(session.hello_frame())
    session.ingest(hello(session, "a", ["a"]))
    session.ingest(seq(session, "a", 1))
    session.ingest(">\nk:1\n.\n")
    session.ingest(hello(session, "spine", [], role="duplex"))
    session.ingest(seq(session, "spine", 1))
    session.ingest(">\n>a\n<\n.\n")
    session.ingest(seq(session, "spine", 2))
    session.ingest(">\n#note\n>a\nzz:9\n<\ngone:1\n.\n")
    assert "SEAT_SPAN_COVERS_GRAFT" in errors
    assert session.seat(["a"]).state == "steady"
    assert session.seat(["a"]).value()["k"] == 1
    assert "replaced" not in session.seat(["a"]).value()
    assert session.value()["a"]["k"] == 1
    assert session.value()["keep"] == 3
    assert "a" in session.spine.escape_paths()
    assert "keep" in session.spine.escape_paths()
    note = session.seat(["note"])
    assert note.reason == "projected"
    assert note.value()["a"] is session.value()["a"]
    assert note.value()["keep"] == 3


def test_yielded_phase_is_resent_whole_and_stays_out_of_the_log():
    from xaiop.control.resume_log import ResumeWireLog

    session = XaiopSession(seats=True, mode="cross", quantum_lines=1, session_id="sess")
    log = ResumeWireLog()
    session.set_resume_log(log)
    session.ingest(session.hello_frame())
    a = session.open_slice(path=["a"], id="a", role="producer", quantum_lines=1)
    b = session.open_slice(path=["b"], id="b", role="producer", quantum_lines=1)
    a.write("k:1\nk:2\n")
    b.write("m:1\n.\n")
    sent = session.take_outbound()
    assert "yield" in sent
    assert a.log_seq == 0
    assert log.highest_seq == 0
    child = {"sessionId": "sess", "path": ["a"], "parent": [], "id": "a"}
    assert log.wires_after(0, child) == ""
    replay = session.resume_wire(0, {"path": ["a"]})
    assert "#!xaiop/slice/v1" in replay
    assert "k:1\nk:2\n" in replay
    assert "yield" not in replay
    a.write(".\n")
    session.take_outbound()
    assert a.log_seq == 1
    stored = log.wires_after(0, child)
    assert "k:1\nk:2\n.\n" in stored
    assert "#!xaiop/seq/v1" not in stored
