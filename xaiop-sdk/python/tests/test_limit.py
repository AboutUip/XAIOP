from xaiop import DotCheckpointEngine, XaiopByteParser


def test_no_limit_never_notifies() -> None:
    calls = {"n": 0}
    parser = XaiopByteParser(mode="addressable", on_limit=lambda _n: calls.__setitem__("n", 1))
    parser.push(">\nk:abcd\n.\n")
    parser.finish()
    assert calls["n"] == 0
    assert parser.value() == {"k": "abcd"}


def test_decoded_content_crosses_the_line_limit_once_per_line() -> None:
    seen: list[dict] = []
    parser = XaiopByteParser(mode="addressable", line_limit=4, on_limit=seen.append)
    parser.push(">\nk:abc")
    assert seen == []
    parser.push("d\n")
    assert len(seen) == 1
    assert seen[0]["kind"] == "line"
    assert seen[0]["length"] == 4
    assert seen[0]["paths"] == [["k"]]
    parser.push("m:abcd\n.\n")
    parser.finish()
    assert len(seen) == 2
    assert parser.value() == {"k": "abcd", "m": "abcd"}


def test_tree_limit_counts_fed_characters_and_walk_stays_quiet() -> None:
    seen: list[str] = []
    parser = XaiopByteParser(
        mode="addressable",
        tree_limit=4,
        on_limit=lambda notice: seen.append(notice["kind"] + ":" + str(notice["length"])),
    )
    parser.push(">\nk:ab\n.\n")
    parser.finish()
    assert seen == ["tree:4"]
    assert parser.value() == {"k": "ab"}

    walk = {"n": 0}
    walking = XaiopByteParser(mode="walk", tree_limit=1, on_limit=lambda _n: walk.__setitem__("n", 1))
    walking.push(">\nk:abcd\n.\n")
    walking.finish()
    assert walk["n"] == 0


def test_smaller_overwrite_arms_the_next_tree_crossing() -> None:
    calls = {"n": 0}
    parser = XaiopByteParser(
        mode="addressable", tree_limit=5, on_limit=lambda _n: calls.__setitem__("n", calls["n"] + 1)
    )
    parser.push(">\nk:abcd\n")
    assert calls["n"] == 1
    parser.push("k:a\n")
    assert calls["n"] == 1
    parser.push("k:abcd\n.\n")
    parser.finish()
    assert calls["n"] == 2
    assert parser.value() == {"k": "abcd"}


def test_omitted_sibling_does_not_add_to_the_tree() -> None:
    calls = {"n": 0}
    parser = XaiopByteParser(mode="addressable", tree_limit=11)
    parser.watch(["keep"])
    parser.on_limit(lambda _n: calls.__setitem__("n", calls["n"] + 1))
    parser.push(">\n>keep\nv:aa\n<\n>skip\nv:bbbbbbbb\n<\n.\n")
    parser.finish()
    assert calls["n"] == 0
    assert parser.value() == {"keep": {"v": "aa"}}


def test_hook_return_value_does_not_change_the_tree() -> None:
    parser = XaiopByteParser(mode="addressable", line_limit=1, on_limit=lambda _n: "drop")
    parser.push(">\nk:abcd\n.\n")
    parser.finish()
    assert parser.value() == {"k": "abcd"}


def test_checkpoint_open_value_and_fed_tree_use_the_same_counts() -> None:
    seen: list[str] = []
    eng = DotCheckpointEngine(
        {
            "lineLimit": 4,
            "treeLimit": 4,
            "onLimit": lambda notice: seen.append(notice["kind"] + ":" + str(notice["length"])),
        }
    )
    eng.push(">\nk:abc")
    assert seen == []
    eng.push("d\n.\n")
    eng.finish()
    assert seen == ["line:4", "tree:6"]
    assert eng.snapshot == {"k": "abcd"}
