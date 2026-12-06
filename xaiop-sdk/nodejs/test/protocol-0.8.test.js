import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { rejectedBy07 } from "../../conformance/protocol-0.8/judge07.mjs";
import {
  LINE_KIND,
  LiveXaiopParser,
  XaiopEncodeError,
  XaiopSyntaxError,
  classifyLine,
  compileChanges,
  compileOps,
  compileStatement,
  encodeAbsolute,
  materializeSnapshot,
  parseSync,
} from "../dist/index.js";

const CASES = JSON.parse(
  fs.readFileSync(
    path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      "../../conformance/protocol-0.8/cases.json",
    ),
    "utf8",
  ),
).cases;

function numEq(a, b) {
  if (typeof a === "number" && typeof b === "number") return a === b;
  return Object.is(a, b);
}

function deepEq(a, b) {
  if (a && b && typeof a === "object" && typeof b === "object") {
    if (Array.isArray(a) || Array.isArray(b)) {
      if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
      return a.every((x, i) => deepEq(x, b[i]));
    }
    const ak = Object.keys(a);
    const bk = Object.keys(b);
    if (ak.length !== bk.length) return false;
    return ak.every((k) => Object.prototype.hasOwnProperty.call(b, k) && deepEq(a[k], b[k]));
  }
  return numEq(a, b);
}

function cursorEq(actual, expect) {
  if (actual.length !== expect.length) return false;
  return actual.every((info, i) => {
    const want = expect[i];
    return (
      info.kind === want.kind &&
      info.length === want.length &&
      deepEq(info.path, want.path)
    );
  });
}

function asList(value) {
  return Array.isArray(value) ? value : [value];
}

for (const c of CASES) {
  if (c.kind === "generate") {
    test(`protocol-0.8 ${c.id}`, () => {
      const opts = { symbolKeys: c.symbolKeys === true };
      if (Object.prototype.hasOwnProperty.call(c, "absolute")) {
        const wire = encodeAbsolute(c.absolute, opts);
        assert.equal(wire, c.expectWire, c.id);
        const parsed = materializeSnapshot(parseSync(wire, opts));
        assert.ok(
          deepEq(parsed, c.expect),
          `${c.id}\n${JSON.stringify(parsed)}\n${JSON.stringify(c.expect)}`,
        );
        return;
      }
      const runNamed = () => compileOps(asList(c.named), opts);
      const runStatement = () => compileStatement(c.statement, opts);
      const runEvent = () => compileChanges(asList(c.event), opts);
      if (c.error) {
        assert.throws(runNamed, XaiopEncodeError);
        assert.throws(runStatement, XaiopEncodeError);
        assert.throws(runEvent, XaiopEncodeError);
        return;
      }
      const wires = [runNamed(), runStatement()];
      if (c.event !== undefined) wires.push(runEvent());
      for (const wire of wires) assert.equal(wire, c.expectWire, c.id);
      const parsed = materializeSnapshot(parseSync(`${c.prefix || ""}${c.expectWire}`, opts));
      assert.ok(
        deepEq(parsed, c.expect),
        `${c.id}\n${JSON.stringify(parsed)}\n${JSON.stringify(c.expect)}`,
      );
    });
    continue;
  }
  test(`protocol-0.8 ${c.id}`, () => {
    const opts = { symbolKeys: c.symbolKeys === true };
    if (c.kind === "parse_error") {
      assert.throws(() => parseSync(c.wire, opts), XaiopSyntaxError);
      return;
    }
    if (c.kind === "rollback") {
      const live = new LiveXaiopParser(opts);
      if (c.prefix) live.feedText(c.prefix);
      const before = materializeSnapshot(live.value());
      const cursors = live.cursorInfos();
      assert.throws(() => live.feedLine(c.line), XaiopSyntaxError);
      assert.ok(deepEq(materializeSnapshot(live.value()), c.expect), c.id);
      assert.ok(deepEq(before, c.expect), c.id);
      if (c.cursor) assert.ok(cursorEq(live.cursorInfos(), c.cursor), c.id);
      else assert.ok(cursorEq(live.cursorInfos(), cursors), c.id);
      return;
    }
    if (c.kind !== "parse") throw new Error(`unknown kind ${c.kind}`);
    const parsed = materializeSnapshot(parseSync(c.wire, opts));
    assert.ok(deepEq(parsed, c.expect), c.id);
    const live = new LiveXaiopParser(opts);
    live.feedText(c.wire);
    assert.ok(deepEq(materializeSnapshot(live.value()), c.expect), c.id);
    if (c.cursor) assert.ok(cursorEq(live.cursorInfos(), c.cursor), c.id);
  });
}

test("judge07 only marks cursor-independent 0.7 rejects", () => {
  for (const line of ["+2", "+02", "~a>>b", "^a>>b", "%a>b", "?1..3", "?-1", "?'item", "'item value"]) {
    assert.equal(rejectedBy07(line), true, line);
  }
  for (const line of [">'item", ">?2", ":'item value", "+2:x", "+count:1"]) {
    assert.equal(rejectedBy07(line), false, line);
  }
});

test("line kinds keep old ids and name the new operators", () => {
  assert.equal(LINE_KIND.CONTENT, "content");
  assert.equal(LINE_KIND.SELECT, "select");
  assert.equal(classifyLine("+2").kind, LINE_KIND.INSERT);
  assert.equal(classifyLine("~a>>b").kind, LINE_KIND.MOVE);
  assert.equal(classifyLine("^a>>b").kind, LINE_KIND.COPY);
  assert.equal(classifyLine("%a>b").kind, LINE_KIND.RENAME);
  assert.equal(classifyLine("+2:x").kind, LINE_KIND.CONTENT);
  assert.equal(classifyLine("+count:1").kind, LINE_KIND.CONTENT);
  assert.equal(classifyLine("'k:v").kind, LINE_KIND.CONTENT);
  assert.equal(classifyLine("'item value").kind, LINE_KIND.UNKNOWN);
  assert.equal(classifyLine("?'item").kind, LINE_KIND.SELECT);
});

test("rename and move keep the same value", () => {
  const live = new LiveXaiopParser();
  live.feedText(">\n>holder\n>child\nn:1\n<\n");
  const child = live.value().holder.child;
  live.feedLine("%child>kid");
  assert.equal(live.value().holder.kid, child);
  const box = new LiveXaiopParser();
  box.feedText(">\n>arr-\n>\nid:a\n<\n<\n");
  const obj = box.value().arr[0];
  box.feedLine("~arr>?0>>dest");
  assert.equal(box.value().dest, obj);
  assert.deepEqual(box.value().arr, []);
});

test("a one-index range is still broadcast", () => {
  const live = new LiveXaiopParser();
  live.feedText(">\n>rows-\n>\nn:1\n<\n?0..0\n");
  assert.equal(live.cursorInfos().length, 1);
  assert.throws(() => live.feedLine("+0"), /broadcast/);
});
