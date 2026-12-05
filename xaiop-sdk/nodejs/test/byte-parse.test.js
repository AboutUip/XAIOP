import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  parseSync,
  XaiopByteParser,
  XaiopSink,
} from "../dist/index.js";

const corpus = JSON.parse(
  readFileSync(
    join(dirname(fileURLToPath(import.meta.url)), "../../conformance/byte-parse/cases.json"),
    "utf8",
  ),
);

function canon(value) {
  if (value === null || value === undefined) return "null";
  if (typeof value === "string") return JSON.stringify(value);
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    return Number.isInteger(value) ? String(value) : JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canon).join(",")}]`;
  if (typeof value === "object") {
    if (value.isFragment) return canon({ $fragment: value.entries });
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canon(value[key])}`).join(",")}}`;
  }
  throw new Error(`cannot canon ${typeof value}`);
}

function optionsOf(entry, mode) {
  return {
    mode,
    symbolKeys: entry.symbolKeys === true,
    demuxControl: entry.demuxControl === true,
    recover: entry.recover || "off",
    retainEvents: true,
  };
}

function replay(entry, mode, bytes, finish) {
  const parser = new XaiopByteParser(optionsOf(entry, mode));
  const events = [];
  let error = null;
  try {
    for (const chunk of bytes) events.push(...parser.push(chunk));
    if (finish) events.push(...parser.finish());
  } catch (err) {
    error = err;
  }
  return { parser, events, error };
}

function wireOf(entry) {
  const hex = entry.steps.flatMap((step) => step.chunksHex).join("");
  return Buffer.from(hex, "hex").toString("utf8");
}

function project(events) {
  const structural = [];
  const texts = [];
  for (const ev of events) {
    if (ev.type === "error") continue;
    if (ev.type === "content-text") {
      const key = canon([ev.key, ev.paths]);
      const last = texts[texts.length - 1];
      if (last && last.key === key) last.text += ev.text;
      else texts.push({ key, text: ev.text });
    } else {
      structural.push(ev);
    }
  }
  return { structural, texts };
}

test("byte corpus matches across modes, trees, and byte splits", () => {
  assert.equal(corpus.version, 1);
  assert.ok(corpus.cases.length >= 90);
  for (const entry of corpus.cases) {
    for (const mode of entry.modes) {
      const parser = new XaiopByteParser(optionsOf(entry, mode));
      for (const step of entry.steps) {
        let error = null;
        const start = parser.events.length;
        try {
          for (const hex of step.chunksHex) parser.push(Buffer.from(hex, "hex"));
          if (step.finish) parser.finish();
        } catch (err) {
          error = err;
        }
        const got = parser.events.slice(start);
        assert.equal(canon(got), canon(step.events), `${entry.name} ${mode}`);
        if (step.error) {
          assert.ok(error, entry.name);
          assert.equal(error.code, step.error.code, entry.name);
          assert.equal(error.line, step.error.line, entry.name);
        } else {
          assert.equal(error, null, entry.name);
        }
      }
      if (entry.tree !== undefined && mode === "addressable") {
        assert.equal(canon(parser.value()), canon(entry.tree), entry.name);
      }
    }
    if (!entry.recover || entry.recover === "off") {
      for (const step of entry.steps) {
        assert.ok(step.events.every((ev) => ev.type !== "recover" && ev.type !== "content-cancel"));
      }
    }
    if (entry.name === "guess-legal-untouched") {
      for (const step of entry.steps) {
        assert.ok(step.events.every((ev) => ev.type !== "recover"));
      }
    }
    if (entry.name === "structure-drop-escape") {
      assert.ok(entry.steps[0].events.some((ev) => ev.type === "content-cancel"));
    }
    if (entry.compareParseSync && entry.modes.includes("addressable")) {
      const parsed = parseSync(wireOf(entry), { symbolKeys: entry.symbolKeys === true });
      assert.equal(canon(parsed), canon(entry.tree), `${entry.name} parseSync`);
    }
    if (entry.expectParseSyncError) {
      assert.throws(
        () => parseSync(wireOf(entry), { symbolKeys: entry.symbolKeys === true }),
        `${entry.name} parseSync`,
      );
    }
    if (entry.splitStable) {
      const bytes = Buffer.from(entry.steps.flatMap((step) => step.chunksHex).join(""), "hex");
      const finish = entry.steps[entry.steps.length - 1].finish === true;
      for (const mode of entry.modes) {
        const whole = replay(
          entry,
          mode,
          entry.steps.flatMap((step) => step.chunksHex.map((hex) => Buffer.from(hex, "hex"))),
          finish,
        );
        const split = replay(
          entry,
          mode,
          Array.from(bytes, (_b, i) => bytes.subarray(i, i + 1)),
          finish,
        );
        assert.equal(whole.error, null, entry.name);
        assert.equal(split.error, null, entry.name);
        const a = project(whole.events);
        const b = project(split.events);
        assert.equal(canon(a.structural), canon(b.structural), `${entry.name} ${mode} split`);
        assert.equal(canon(a.texts), canon(b.texts), `${entry.name} ${mode} text`);
        if (mode === "addressable") {
          assert.equal(canon(whole.parser.value()), canon(split.parser.value()), entry.name);
        }
      }
    }
  }
});

test("sink append, replace, and clone stay on their paths", () => {
  const texts = [];
  const commits = [];
  const clones = [];
  let replaceSawText = false;
  const sink = new XaiopSink({ mode: "addressable" });
  sink.on(["article", "body", "text"], "append", {
    onText: (text) => texts.push(text),
  });
  sink.on(["n"], "replace", {
    onText: () => {
      replaceSawText = true;
    },
    onCommit: (value) => commits.push(value),
  });
  sink.on(["n"], "clone", {
    onCommit: (value) => clones.push(value),
  });
  sink.push(">\n>article\n>body\ntext:hel");
  sink.push("lo\n<\n<\nn:1");
  sink.push("2\n");
  sink.finish();
  assert.deepEqual(texts, ["hel", "lo"]);
  assert.equal(replaceSawText, false);
  assert.deepEqual(commits, [12]);
  assert.deepEqual(clones, [12]);
  assert.deepEqual(sink.value(), { article: { body: { text: "hello" } }, n: 12 });
});

test("sink paths are exact and walk has no tree", () => {
  const texts = [];
  const nested = [];
  const sink = new XaiopSink({ mode: "addressable" });
  sink.on(["obj"], "append", { onText: (text) => texts.push(text) });
  sink.on(["obj", "k"], "append", { onText: (text) => nested.push(text) });
  sink.push(">\n>obj\nk:hello\n");
  sink.finish();
  assert.deepEqual(texts, []);
  assert.deepEqual(nested, ["hello"]);
  const walk = new XaiopByteParser({ mode: "walk" });
  walk.push("k:1\n");
  walk.finish();
  assert.throws(() => walk.value(), (err) => err.code === "no-tree");
  assert.throws(() => walk.push("a"), (err) => err.code === "closed");
});

test("sink cancel, recover, and onEvent follow the path", () => {
  const k = [];
  const other = [];
  const types = [];
  let replaceSawText = false;
  let replaceCancelled = false;
  const dropped = new XaiopSink({ mode: "addressable", recover: "structure" });
  dropped.onEvent((ev) => types.push(ev.type));
  dropped.on(["k"], "append", {
    onText: (text) => k.push("text:" + text),
    onCancel: () => k.push("cancel"),
    onRecover: (ev) => k.push("recover:" + ev.action),
  });
  dropped.on(["m"], "append", {
    onText: (text) => other.push(text),
    onCancel: () => other.push("cancel"),
    onRecover: () => other.push("recover"),
  });
  dropped.on(["k"], "replace", {
    onText: () => {
      replaceSawText = true;
    },
    onCancel: () => {
      replaceCancelled = true;
    },
  });
  dropped.push(">\nk:ab\\q\nm:2\n");
  dropped.finish();
  assert.deepEqual(k, ["text:abq", "cancel", "recover:drop"]);
  assert.deepEqual(other, ["2"]);
  assert.equal(replaceSawText, false);
  assert.equal(replaceCancelled, true);
  assert.ok(types.includes("structure"));
  assert.ok(types.includes("content-cancel"));
  assert.ok(types.includes("recover"));

  const rewritten = [];
  const guessed = new XaiopSink({ mode: "addressable", recover: "guess" });
  guessed.on(["k"], "append", {
    onText: (text) => rewritten.push("text:" + text),
    onCancel: () => rewritten.push("cancel"),
    onRecover: (ev) => rewritten.push("recover:" + ev.action),
  });
  guessed.push("k:ab\\q\n");
  guessed.finish();
  assert.deepEqual(rewritten, ["text:abq", "cancel", "recover:rewrite", "text:abq"]);
});

test("acceptance locks recovery trees and sink edges", () => {
  const samples = [
    ["structure", ">\nk:ab\\q\nm:2\n", { m: 2 }],
    ["structure", ">\n>article\n>bo dy\n>x\nk:1\n<\n<\ntitle:ok\n", { article: { title: "ok" } }],
    ["structure", ">\n>article\n>bo dy\nk:1\n.\ntitle:ok\n", { article: {}, title: "ok" }],
    ["structure", "=nope\nk:1\n", { $fragment: { k: 1 } }],
    ["structure", "text:ab\\", {}],
    ["guess", ">>item\nk:1\n", { $fragment: { item: { k: 1 } } }],
    ["guess", ">\n:12\n", { _: [12] }],
    ["guess", "=meta\nname:a\n", { $fragment: { meta: { name: "a" } } }],
    ["guess", "k:ab\\q\n", { $fragment: { k: "abq" } }],
    ["guess", ">\nk:1\n", { k: 1 }],
    ["guess", ">\n>box-\n>item\nk:1\n", { box: [], item: { k: 1 } }],
    ["guess", "a:1\n>\nb:2\n", { $fragment: { a: 1, b: 2 } }],
    ["guess", ">\n&\nk:1\n", { k: 1 }],
    ["guess", "-\n?2\n", [{}, {}, {}]],
  ];
  for (const [recover, wire, tree] of samples) {
    const parser = new XaiopByteParser({ mode: "addressable", recover });
    parser.push(wire);
    if (!wire.endsWith("\n")) parser.finish();
    else parser.finish();
    assert.equal(canon(parser.value()), canon(tree), wire);
  }

  assert.throws(() => {
    new XaiopByteParser({ mode: "addressable" }).push("k:ab\\q\n");
  }, (err) => err.code === "syntax");

  const walk = new XaiopByteParser({ mode: "walk", recover: "guess" });
  walk.push("k:1\n");
  walk.finish();
  assert.throws(() => walk.value(), (err) => err.code === "no-tree");

  const wire = ">\nk:ab\\q\nm:2\n";
  const direct = new XaiopByteParser({
    mode: "addressable",
    recover: "structure",
    retainEvents: true,
  });
  direct.push(wire);
  direct.finish();
  const seen = [];
  const sink = new XaiopSink({ mode: "addressable", recover: "structure" });
  sink.onEvent((ev) => seen.push(ev.type));
  sink.on(["k", "x"], "append", {
    onCancel: () => {
      throw new Error("prefix path must not cancel");
    },
    onRecover: () => {
      throw new Error("prefix path must not recover");
    },
  });
  sink.push(wire);
  sink.finish();
  assert.deepEqual(seen, direct.events.map((ev) => ev.type));

  let recovered = false;
  const skip = new XaiopSink({ mode: "addressable", recover: "structure" });
  skip.on(["article"], "append", {
    onRecover: () => {
      recovered = true;
    },
  });
  skip.push(">\n>article\n>bo dy\nk:1\n<\ntitle:ok\n");
  skip.finish();
  assert.equal(recovered, false);
  assert.equal(canon(skip.value()), canon({ article: { title: "ok" } }));
});

test("a failed byte parser stays closed", () => {
  const parser = new XaiopByteParser({ mode: "walk" });
  assert.throws(() => parser.push("="), (err) => err.code === "address-operator");
  assert.throws(() => parser.push("a"), (err) => err.code === "closed");
  assert.throws(() => parser.finish(), (err) => err.code === "closed");
});
