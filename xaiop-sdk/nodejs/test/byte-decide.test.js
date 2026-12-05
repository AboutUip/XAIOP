import assert from "node:assert/strict";
import { test } from "node:test";
import {
  decideGuess,
  decideStructure,
  parseSync,
  STREAM_STATUS,
  TRANSPORT_KIND,
  XaiopByteParser,
  XaiopSink,
  XaiopStream,
} from "../dist/index.js";
import { chunksOf, runRawStream, waitStatus } from "./helpers/stream.js";

test("text hook rewrites the fragment and the committed value", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide((ctx) => {
    if (ctx.when === "text" && ctx.text === "hel") return "HEL";
    return undefined;
  });
  parser.push(">\nk:hel");
  parser.push("lo\n.\n");
  parser.finish();
  const all = parser.events.filter((ev) => ev.type === "content-text").map((ev) => ev.text);
  assert.deepEqual(all, ["HEL", "lo"]);
  assert.deepEqual(parser.value(), { k: "HELlo" });
});

test("text hook null drops that fragment", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide((ctx) => (ctx.when === "text" && ctx.text === "no") ? null : undefined);
  parser.push(">\nk:yes");
  parser.push("no\n.\n");
  parser.finish();
  const texts = parser.events.filter((ev) => ev.type === "content-text").map((ev) => ev.text);
  assert.deepEqual(texts, ["yes"]);
  assert.deepEqual(parser.value(), { k: "yes" });
});

test("line hook drops or rewrites before the tree write", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide((ctx) => {
    if (ctx.when !== "line") return undefined;
    if (ctx.raw.startsWith("b:")) return null;
    if (ctx.view.key === "a") return "a:7";
    return undefined;
  });
  parser.push(">\na:1\nb:2\nc:3\n.\n");
  parser.finish();
  assert.deepEqual(parser.value(), { a: 7, c: 3 });
});

test("error hook null keeps the parser open", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide((ctx) => (ctx.when === "error" ? null : undefined));
  parser.push(">\nk:ab\\q\nk:2\n.\n");
  parser.finish();
  assert.equal(parser.failed, false);
  assert.deepEqual(parser.value(), { k: 2 });
});

test("error hook string replaces the bad line", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide((ctx) => (ctx.when === "error" ? "k:9" : undefined));
  parser.push(">\nk:ab\\q\n.\n");
  parser.finish();
  assert.deepEqual(parser.value(), { k: 9 });
});

test("decideGuess matches the recover guess tree", () => {
  const wire = ">\nk:ab\\q\n.\n";
  const preset = new XaiopByteParser({ retainEvents: true,  mode: "addressable", recover: "guess" });
  preset.push(wire);
  preset.finish();
  const hooked = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  hooked.onDecide((ctx) => (ctx.when === "error" ? decideGuess(ctx) : undefined));
  hooked.push(wire);
  hooked.finish();
  assert.deepEqual(hooked.value(), preset.value());
});

test("decideStructure matches the recover structure tree", () => {
  const wire = ">\n>bad\nk:1\n<\nk:2\n.\n";
  const preset = new XaiopByteParser({ retainEvents: true,  mode: "addressable", recover: "structure" });
  preset.push(wire);
  preset.finish();
  const hooked = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  hooked.onDecide((ctx) => (ctx.when === "error" ? decideStructure(ctx) : undefined));
  hooked.push(wire);
  hooked.finish();
  assert.deepEqual(hooked.value(), preset.value());
});

test("no decide hook still fails a bad escape", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  assert.throws(() => parser.push("k:ab\\q\n"), /unknown Content escape/);
});

test("sink forwards onDecide", () => {
  const sink = new XaiopSink({ mode: "addressable" });
  sink.onDecide((ctx) => (ctx.when === "line" && ctx.raw === "b:1" ? null : undefined));
  sink.push(">\na:1\nb:1\n.\n");
  sink.finish();
  assert.deepEqual(sink.value(), { a: 1 });
});

test("RAW stream drops a line without a second parser", async () => {
  const source = ">\na:1\nb:1\n.\n";
  const { done } = await runRawStream(source, chunksOf(source), {
    decide(ctx) {
      if (ctx.when === "line" && ctx.raw.startsWith("b:")) return null;
      return undefined;
    },
    mergeChunkWindow: false,
  });
  assert.deepEqual(done, { a: 1 });
});

test("decide chain sees the rewritten text and null stops the chain", () => {
  const seen = [];
  let second = 0;
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide((ctx) => {
    if (ctx.when !== "text") return undefined;
    seen.push(ctx.text);
    return ctx.text === "ab" ? "AB" : undefined;
  });
  parser.onDecide((ctx) => {
    if (ctx.when !== "text") return undefined;
    second += 1;
    seen.push(`second:${ctx.text}`);
    return ctx.text === "AB" ? null : undefined;
  });
  parser.push(">\nk:ab\n.\n");
  parser.finish();
  assert.deepEqual(seen, ["ab", "second:AB"]);
  assert.equal(second, 1);
  assert.deepEqual(parser.value(), { k: "" });
});

test("clearDecide restores a hard failure", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide(() => null);
  parser.clearDecide();
  assert.throws(() => parser.push("k:ab\\q\n"), /unknown Content escape/);
  assert.equal(parser.failed, true);
});

test("decide hook rejects a non-function and a bad return", () => {
  const parser = new XaiopByteParser();
  assert.throws(() => parser.onDecide(null), /function/);
  parser.onDecide(() => 1);
  assert.throws(() => parser.push(">\nk:a\n"), /string, null, or undefined/);
  parser.clearDecide();
  parser.onDecide((ctx) => (ctx.when === "text" ? decideStructure({ when: "error" }) : undefined));
  assert.throws(() => parser.push(">\nk:a\n"), /only valid for an error/);
});

test("text rewrite types numbers and round-trips escaped newlines", () => {
  const numbers = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  numbers.onDecide((ctx) => (ctx.when === "text" && ctx.text === "1" ? "42" : undefined));
  numbers.push(">\nk:1\n.\n");
  numbers.finish();
  assert.deepEqual(numbers.value(), { k: 42 });

  const lines = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  lines.onDecide((ctx) => (ctx.when === "text" && ctx.text === "a" ? "b\nc" : undefined));
  lines.push(">\nk:a\n.\n");
  lines.finish();
  assert.deepEqual(lines.value(), { k: "b\nc" });
});

test("dropping the only text fragment commits an empty string", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide((ctx) => (ctx.when === "text" ? null : undefined));
  parser.push(">\nk:zz\n.\n");
  parser.finish();
  assert.deepEqual(parser.value(), { k: "" });
  assert.deepEqual(
    parser.events.filter((ev) => ev.type === "content-text"),
    [],
  );
});

test("line drop cancels content that was already opened", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide((ctx) => (ctx.when === "line" && ctx.raw === "k:1" ? null : undefined));
  parser.push(">\nk:1\n.\n");
  parser.finish();
  const types = parser.events.map((ev) => ev.type);
  assert.ok(types.includes("content-open"));
  assert.ok(types.includes("content-text"));
  assert.ok(types.includes("content-cancel"));
  assert.equal(types.includes("content-commit"), false);
  assert.deepEqual(parser.value(), {});
});

test("a bad escape split across pushes is dropped and the next line survives", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide((ctx) => (ctx.when === "error" ? null : undefined));
  parser.push(">\nk:ab\\q");
  parser.push("XX\nk:3\n.\n");
  parser.finish();
  assert.equal(parser.failed, false);
  assert.deepEqual(parser.value(), { k: 3 });
});

test("a replacement line that is itself illegal closes the parser", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide((ctx) => (ctx.when === "error" ? "" : undefined));
  assert.throws(() => parser.push(">\nk:ab\\q\n.\n"));
  assert.equal(parser.failed, true);
  assert.throws(() => parser.push("k:1\n"), /closed/);
});

test("undefined on error falls through to the recover preset", () => {
  const wire = ">\nk:ab\\q\n.\n";
  const preset = new XaiopByteParser({ retainEvents: true,  mode: "addressable", recover: "guess" });
  preset.push(wire);
  preset.finish();
  const hooked = new XaiopByteParser({ retainEvents: true,  mode: "addressable", recover: "guess" });
  hooked.onDecide(() => undefined);
  hooked.push(wire);
  hooked.finish();
  assert.deepEqual(hooked.value(), preset.value());
});

test("CRLF content is one value and retainWire returns committed lines", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.retainWire();
  parser.onDecide((ctx) => (ctx.when === "line" && ctx.raw === "k:ab" ? "k:AB" : undefined));
  parser.push(">\r\nk:ab\r\n.\r\n");
  parser.finish();
  assert.deepEqual(parser.value(), { k: "AB" });
  assert.equal(parser.takeWire(), ">\nk:AB\n.\n");
  assert.equal(parser.takeWire(), "");
});

test("finish decides a trailing line that never saw a newline", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "addressable" });
  parser.onDecide((ctx) => (ctx.when === "line" && ctx.raw === "k:1" ? "k:8" : undefined));
  parser.push(">\nk:1");
  parser.finish();
  assert.deepEqual(parser.value(), { k: 8 });
});

test("walk mode still has no tree when a text hook runs", () => {
  const parser = new XaiopByteParser({ retainEvents: true,  mode: "walk" });
  parser.onDecide((ctx) => (ctx.when === "text" ? ctx.text.toUpperCase() : undefined));
  parser.push("k:ab\n");
  parser.finish();
  assert.throws(() => parser.value(), (err) => err.code === "no-tree");
  assert.deepEqual(
    parser.events.filter((ev) => ev.type === "content-text").map((ev) => ev.text),
    ["AB"],
  );
});

test("a stream with no decide hook matches one-shot parse", async () => {
  const source = ">\na:1\nb:2\n.\n";
  const { done } = await runRawStream(source, chunksOf(source), { mergeChunkWindow: false });
  assert.deepEqual(done, parseSync(source));
});

test("stream text rewrite is visible in the final snapshot", async () => {
  const source = ">\nk:hel";
  const rest = "lo\n.\n";
  const { done } = await runRawStream("", chunksOf(source, rest), {
    mergeChunkWindow: false,
    decide(ctx) {
      if (ctx.when === "text" && ctx.text === "hel") return "HEL";
      return undefined;
    },
  });
  assert.deepEqual(done, { k: "HELlo" });
});

test("onDecide after the first byte is rejected", async () => {
  const stream = new XaiopStream("raw://late", { mergeChunkWindow: false });
  stream.onChunk(() => {});
  stream.onDone(() => {});
  stream.send({ transport: TRANSPORT_KIND.RAW, source: chunksOf(">\na:1\n.\n") });
  await waitStatus(stream, STREAM_STATUS.COMPLETED);
  assert.throws(() => stream.onDecide(() => undefined), /first byte/);
});

test("event log is dropped unless retainEvents is on", () => {
  const parser = new XaiopByteParser({ mode: "addressable" });
  const batch = parser.push(">\nk:1\n");
  assert.equal(parser.events.length, 0);
  assert.ok(batch.some((ev) => ev.type === "content-commit"));
  parser.retainEventsLog();
  parser.push("m:2\n");
  parser.finish();
  assert.ok(parser.events.some((ev) => ev.type === "content-commit"));
  assert.deepEqual(parser.value(), { k: 1, m: 2 });
});

test("a watched path skips sibling subtrees in the tree and the batch", () => {
  const sink = new XaiopSink({ mode: "addressable" });
  const texts = [];
  sink.on(["keep", "v"], "append", { onText: (text) => texts.push(text) });
  const batch = sink.push(">\n>keep\nv:1\n>skip\nv:9\n<\nv:2\n");
  sink.finish();
  assert.deepEqual(texts, ["1", "2"]);
  assert.equal(batch.some((ev) => ev.type === "content-text" && ev.text === "9"), false);
  assert.deepEqual(sink.value(), { keep: { v: 2 } });
});

test("escaped byte scan stays linear as the line grows", () => {
  const time = (n) => {
    const body = "\\".repeat(n);
    const parser = new XaiopByteParser({ retainEvents: true,  mode: "walk" });
    const t0 = process.hrtime.bigint();
    parser.push(`k:${body}\n`);
    parser.finish();
    return Number(process.hrtime.bigint() - t0) / 1e6;
  };
  time(4000);
  const small = time(64000);
  const large = time(256000);
  assert.ok(large < small * 6, `256k ${large.toFixed(1)}ms vs 64k ${small.toFixed(1)}ms`);
  assert.ok(large < 1000, `256k took ${large.toFixed(1)}ms`);
});
