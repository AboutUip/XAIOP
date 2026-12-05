from xaiop import DotCheckpointEngine

PHASE = ">\nk:1\n.\n"


def test_no_limit_never_notifies() -> None:
    calls = {"n": 0}
    eng = DotCheckpointEngine({"on_budget": lambda _stats: calls.__setitem__("n", calls["n"] + 1)})
    eng.push(PHASE)
    eng.finish()
    assert calls["n"] == 0


def test_crossing_notifies_once_until_the_buffer_drops() -> None:
    seen: list[int] = []
    eng = DotCheckpointEngine({"budget": 4, "on_budget": lambda stats: seen.append(stats["length"])})
    eng.push(">\n")
    assert seen == []
    eng.push("k:1\n.\n")
    assert len(seen) == 1
    assert seen[0] >= 4
    eng.push(">\nm:2\n.\n")
    assert len(seen) == 1


def test_hook_compacts_and_the_next_crossing_notifies_again() -> None:
    calls = {"n": 0}

    def notice(stats, eng=None):
        calls["n"] += 1
        if stats["committedAt"] > 0:
            eng.compact_committed()

    eng = DotCheckpointEngine({"budget": 4})
    eng.on_budget(lambda stats: notice(stats, eng))
    eng.push(PHASE)
    assert calls["n"] == 1
    assert eng.buffer_stats()["length"] == 0
    eng.push(PHASE)
    assert calls["n"] == 2
    eng.finish()
    assert eng.snapshot == {"k": 1}


def test_notice_without_compact_leaves_the_same_tree() -> None:
    plain = DotCheckpointEngine({})
    calls = {"n": 0}
    watched = DotCheckpointEngine(
        {"budget": 4, "on_budget": lambda _stats: calls.__setitem__("n", calls["n"] + 1)}
    )
    plain.push(PHASE)
    plain.finish()
    watched.push(PHASE)
    watched.finish()
    assert calls["n"] == 1
    assert watched.snapshot == plain.snapshot


def test_length_equal_to_the_limit_notifies_and_one_under_does_not() -> None:
    wire = ">\nk:1\n.\n"
    hit: list[dict] = []
    exact = DotCheckpointEngine(
        {"budget": len(wire), "on_budget": lambda stats: hit.append(dict(stats))}
    )
    exact.push(wire)
    assert len(hit) == 1
    assert hit[0]["length"] == len(wire)
    assert hit[0]["committedAt"] == len(wire)
    assert hit[0]["pendingBytes"] == 0
    assert hit[0]["openPhase"] is False

    missed = {"n": 0}
    under = DotCheckpointEngine(
        {"budget": len(wire) + 1, "on_budget": lambda _s: missed.__setitem__("n", missed["n"] + 1)}
    )
    under.push(wire)
    under.finish()
    assert missed["n"] == 0
    assert under.snapshot == {"k": 1}


def test_one_character_at_a_time_crosses_on_the_last_character() -> None:
    wire = ">\nk:1\n.\n"
    seen: list[int] = []
    eng = DotCheckpointEngine({"budget": len(wire), "on_budget": lambda stats: seen.append(stats["length"])})
    for ch in wire[:-1]:
        eng.push(ch)
    assert seen == []
    assert eng.buffer_stats()["length"] == len(wire) - 1
    eng.push(wire[-1])
    assert seen == [len(wire)]


def test_non_ascii_uses_buffer_stats_length() -> None:
    wire = ">\nk:你\n.\n"
    hit = {"n": 0}
    miss = {"n": 0}
    exact = DotCheckpointEngine({"budget": len(wire), "on_budget": lambda _s: hit.__setitem__("n", 1)})
    above = DotCheckpointEngine(
        {"budget": len(wire) + 1, "on_budget": lambda _s: miss.__setitem__("n", 1)}
    )
    exact.push(wire)
    above.push(wire)
    assert hit["n"] == 1
    assert miss["n"] == 0
    assert exact.buffer_stats()["length"] == len(wire)


def test_open_line_reports_pending_bytes() -> None:
    seen: list[dict] = []
    eng = DotCheckpointEngine({"budget": 4, "on_budget": lambda stats: seen.append(dict(stats))})
    eng.push(">\nk:hello")
    assert len(seen) == 1
    assert seen[0]["committedAt"] == 0
    assert seen[0]["pendingBytes"] == seen[0]["length"]
    assert seen[0]["openPhase"] is True
    eng.push("\n.\n")
    eng.finish()
    assert len(seen) == 1
    assert eng.snapshot == {"k": "hello"}


def test_empty_input_and_non_positive_limit_stay_quiet() -> None:
    calls = {"n": 0}
    eng = DotCheckpointEngine({"budget": 1, "on_budget": lambda _s: calls.__setitem__("n", calls["n"] + 1)})
    eng.push("")
    assert calls["n"] == 0
    for limit in (0, -1, True):
        eng.budget(limit)
        eng.push(PHASE)
    assert calls["n"] == 0
    try:
        eng.on_budget(None)  # type: ignore[arg-type]
    except TypeError:
        pass
    else:
        raise AssertionError("expected TypeError")


def test_hooks_share_stats_from_before_compact() -> None:
    seen: list[int] = []
    eng = DotCheckpointEngine({"budget": 4})

    def first(stats):
        seen.append(stats["length"])
        eng.compact_committed()

    def second(stats):
        seen.append(stats["length"])

    eng.on_budget(first)
    eng.on_budget(second)
    eng.push(PHASE)
    assert seen == [len(PHASE), len(PHASE)]
    assert eng.buffer_stats()["length"] == 0


def test_compact_outside_the_hook_arms_the_next_crossing() -> None:
    calls = {"n": 0}
    eng = DotCheckpointEngine({"budget": 4, "on_budget": lambda _s: calls.__setitem__("n", calls["n"] + 1)})
    eng.push(PHASE)
    assert calls["n"] == 1
    eng.compact_committed()
    eng.push(PHASE)
    assert calls["n"] == 2
    eng.finish()
    assert eng.snapshot == {"k": 1}


def test_tail_that_stays_over_does_not_notify_again() -> None:
    calls = {"n": 0}

    def notice(stats, eng=None):
        calls["n"] += 1
        if stats["committedAt"] > 0:
            eng.compact_committed()

    eng = DotCheckpointEngine({"budget": 4})
    eng.on_budget(lambda stats: notice(stats, eng))
    eng.push(">\na:1\n.\nk:" + ("x" * 20))
    assert calls["n"] == 1
    assert eng.buffer_stats()["length"] >= 4
    eng.push("y\n.\n")
    assert calls["n"] == 1


def test_push_inside_the_hook_does_not_nest() -> None:
    calls = {"n": 0}
    eng = DotCheckpointEngine({"budget": 4})

    def notice(_stats):
        calls["n"] += 1
        if calls["n"] == 1:
            eng.push(">\nm:2\n.\n")

    eng.on_budget(notice)
    eng.push(PHASE)
    eng.finish()
    assert calls["n"] == 1
    assert eng.snapshot == {"k": 1, "m": 2}


def test_throwing_hook_consumes_that_crossing() -> None:
    calls = {"n": 0}
    eng = DotCheckpointEngine({"budget": 4})

    def notice(_stats):
        calls["n"] += 1
        raise RuntimeError("budget-stop")

    eng.on_budget(notice)
    try:
        eng.push(PHASE)
    except RuntimeError as err:
        assert "budget-stop" in str(err)
    else:
        raise AssertionError("expected RuntimeError")
    eng.push(">\nm:2\n.\n")
    eng.finish()
    assert calls["n"] == 1
    assert eng.snapshot == {"k": 1, "m": 2}


def test_history_refuses_compact_and_consumes_the_crossing() -> None:
    calls = {"n": 0}
    eng = DotCheckpointEngine({"budget": 4, "historySnapshot": True})

    def notice(_stats):
        calls["n"] += 1
        eng.compact_committed()

    eng.on_budget(notice)
    try:
        eng.push(PHASE)
    except RuntimeError as err:
        assert "history" in str(err)
    else:
        raise AssertionError("expected history refusal")
    eng.push(">\nm:2\n.\n")
    eng.finish()
    assert calls["n"] == 1
    assert eng.snapshot == {"k": 1, "m": 2}


def test_hook_registered_after_the_buffer_is_over_runs_once() -> None:
    calls = {"n": 0}
    eng = DotCheckpointEngine({})
    eng.push(PHASE)
    eng.budget(len(PHASE))
    eng.on_budget(lambda _s: calls.__setitem__("n", calls["n"] + 1))
    assert calls["n"] == 1
    eng.on_budget(lambda _s: calls.__setitem__("n", calls["n"] + 1))
    assert calls["n"] == 1


def test_raising_the_limit_waits_for_the_next_crossing() -> None:
    calls = {"n": 0}
    eng = DotCheckpointEngine({"budget": 4, "on_budget": lambda _s: calls.__setitem__("n", calls["n"] + 1)})
    eng.push(PHASE)
    eng.budget(100)
    assert calls["n"] == 1
    eng.push(">\nk:" + ("a" * 100) + "\n.\n")
    assert calls["n"] == 2


def test_lowering_the_limit_while_over_does_not_notify_again() -> None:
    calls = {"n": 0}
    eng = DotCheckpointEngine({"budget": 4, "on_budget": lambda _s: calls.__setitem__("n", calls["n"] + 1)})
    eng.push(PHASE)
    eng.budget(2)
    eng.push(">\nm:2\n.\n")
    assert calls["n"] == 1


def test_hook_return_value_does_not_compact() -> None:
    eng = DotCheckpointEngine({"budget": 4, "on_budget": lambda _s: "compact"})
    eng.push(PHASE)
    assert eng.buffer_stats()["length"] == len(PHASE)


def test_stream_processing_off_notifies_before_commit() -> None:
    seen: list[int] = []
    eng = DotCheckpointEngine(
        {
            "budget": 4,
            "streamProcessing": False,
            "on_budget": lambda stats: seen.append(stats["committedAt"]),
        }
    )
    eng.push(PHASE)
    assert seen == [0]
    eng.finish()
    assert seen == [0]
    assert eng.snapshot == {"k": 1}


def test_clear_budget_stops_further_notices() -> None:
    calls = {"n": 0}
    eng = DotCheckpointEngine({})
    eng.budget(4)
    eng.on_budget(lambda _stats: calls.__setitem__("n", calls["n"] + 1))
    eng.push(PHASE)
    assert calls["n"] == 1
    eng.clear_budget()
    eng.push(">\nm:2\n.\n")
    assert calls["n"] == 1
