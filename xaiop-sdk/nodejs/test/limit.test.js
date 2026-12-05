import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { DotCheckpointEngine, XaiopByteParser } from "../dist/index.js";

describe("line and tree limits", () => {
  test("no limit never notifies", () => {
    let calls = 0;
    const parser = new XaiopByteParser({
      mode: "addressable",
      onLimit() {
        calls++;
      },
    });
    parser.push(">\nk:abcd\n.\n");
    parser.finish();
    assert.equal(calls, 0);
    assert.deepEqual(parser.value(), { k: "abcd" });
  });

  test("decoded content crosses the line limit once per line", () => {
    const seen = [];
    const parser = new XaiopByteParser({
      mode: "addressable",
      lineLimit: 4,
      onLimit(notice) {
        seen.push(notice);
      },
    });
    parser.push(">\nk:abc");
    assert.deepEqual(seen, []);
    parser.push("d\n");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].kind, "line");
    assert.equal(seen[0].length, 4);
    assert.equal(seen[0].limit, 4);
    assert.deepEqual(seen[0].paths, [["k"]]);
    parser.push("m:abcd\n.\n");
    parser.finish();
    assert.equal(seen.length, 2);
    assert.equal(seen[1].kind, "line");
    assert.deepEqual(parser.value(), { k: "abcd", m: "abcd" });
  });

  test("the tree limit counts fed characters and walk mode stays quiet", () => {
    const seen = [];
    const parser = new XaiopByteParser({
      mode: "addressable",
      treeLimit: 4,
      onLimit(notice) {
        seen.push(notice.kind + ":" + notice.length);
      },
    });
    parser.push(">\nk:ab\n.\n");
    parser.finish();
    assert.deepEqual(seen, ["tree:4"]);
    assert.deepEqual(parser.value(), { k: "ab" });

    let walk = 0;
    const walking = new XaiopByteParser({
      mode: "walk",
      treeLimit: 1,
      onLimit() {
        walk++;
      },
    });
    walking.push(">\nk:abcd\n.\n");
    walking.finish();
    assert.equal(walk, 0);
  });

  test("a smaller overwrite can arm the next tree crossing", () => {
    let calls = 0;
    const parser = new XaiopByteParser({
      mode: "addressable",
      treeLimit: 5,
      onLimit() {
        calls++;
      },
    });
    parser.push(">\nk:abcd\n");
    assert.equal(calls, 1);
    parser.push("k:a\n");
    assert.equal(calls, 1);
    parser.push("k:abcd\n.\n");
    parser.finish();
    assert.equal(calls, 2);
    assert.deepEqual(parser.value(), { k: "abcd" });
  });

  test("an omitted sibling does not add to the tree", () => {
    let calls = 0;
    const parser = new XaiopByteParser({ mode: "addressable", treeLimit: 11 });
    parser.watch(["keep"]);
    parser.onLimit(() => {
      calls++;
    });
    parser.push(">\n>keep\nv:aa\n<\n>skip\nv:bbbbbbbb\n<\n.\n");
    parser.finish();
    assert.equal(calls, 0);
    assert.deepEqual(parser.value(), { keep: { v: "aa" } });
  });

  test("a hook return value does not change the tree", () => {
    const parser = new XaiopByteParser({
      mode: "addressable",
      lineLimit: 1,
      onLimit() {
        return "drop";
      },
    });
    parser.push(">\nk:abcd\n.\n");
    parser.finish();
    assert.deepEqual(parser.value(), { k: "abcd" });
  });

  test("checkpoint open value and fed tree use the same counts", () => {
    const seen = [];
    const eng = new DotCheckpointEngine({
      lineLimit: 4,
      treeLimit: 4,
      onChunk() {},
      onLimit(notice) {
        seen.push(notice.kind + ":" + notice.length);
      },
    });
    eng.push(">\nk:abc");
    assert.deepEqual(seen, []);
    eng.push("d\n.\n");
    eng.finish();
    assert.deepEqual(seen, ["line:4", "tree:6"]);
    assert.deepEqual(eng.snapshot, { k: "abcd" });
  });
});
