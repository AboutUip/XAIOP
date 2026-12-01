/**
 * Record the Node reference byte-parser's events into cases.json.
 * The scenario list is the fixture. Re-run only when that list changes.
 *
 *   node xaiop-sdk/conformance/byte-parse/build-corpus.mjs
 */
import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { XaiopByteParser } from "../../nodejs/dist/index.js";

const root = dirname(fileURLToPath(import.meta.url));

function hexOf(text) {
  return Buffer.from(text, "utf8").toString("hex");
}

function normTree(value) {
  if (value && value.isFragment) return { $fragment: value.entries };
  return value ?? null;
}

const scenarios = [
  {
    name: "hello-phase",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\n>article\n>body\ntext:hello\n<\n<\n.\n"], finish: true }],
  },
  {
    name: "number-not-final-until-newline",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [
      { chunks: ["n:1"], finish: false },
      { chunks: ["2\n"], finish: true },
    ],
  },
  {
    name: "forced-string",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\nn: 12\n"], finish: true }],
  },
  {
    name: "escape-split",
    modes: ["walk", "addressable"],
    compareParseSync: true,
    steps: [
      { chunks: ["text:ab\\"], finish: false },
      { chunks: ["n\n"], finish: true },
    ],
  },
  {
    name: "dangling-escape",
    modes: ["walk", "addressable"],
    expectParseSyncError: true,
    steps: [{ chunks: ["text:ab\\"], finish: true }],
  },
  {
    name: "bad-escape",
    modes: ["walk", "addressable"],
    expectParseSyncError: true,
    steps: [{ chunks: ["text:ab\\q\n"], finish: false }],
  },
  {
    name: "utf8-split",
    modes: ["walk", "addressable"],
    compareParseSync: true,
    steps: [
      {
        chunksHex: ["746578743a", "e4", "bd", "a00a"],
        finish: true,
      },
    ],
  },
  {
    name: "truncated-utf8",
    modes: ["walk", "addressable"],
    steps: [{ chunksHex: ["746578743ae4"], finish: true }],
  },
  {
    name: "invalid-utf8",
    modes: ["walk", "addressable"],
    steps: [{ chunksHex: ["ff"], finish: false }],
  },
  {
    name: "array-dash-and-scalar",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">tags", "-\n:a\n"], finish: true }],
  },
  {
    name: "array-objects",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\n>items-\nname:a\nname:b\n"], finish: true }],
  },
  {
    name: "crlf",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\r\n>t\r\nk:v\r\n"], finish: true }],
  },
  {
    name: "empty-line",
    modes: ["walk", "addressable"],
    expectParseSyncError: true,
    steps: [{ chunks: ["a:1\n\nb:2\n"], finish: false }],
  },
  {
    name: "trailing-newlines",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: ["a:1\n\n"], finish: true }],
  },
  {
    name: "pop-root",
    modes: ["walk", "addressable"],
    expectParseSyncError: true,
    steps: [{ chunks: ["<\n"], finish: false }],
  },
  {
    name: "stack-gt",
    modes: ["walk", "addressable"],
    expectParseSyncError: true,
    steps: [{ chunks: [">>x\n"], finish: false }],
  },
  {
    name: "annotation",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: ["# hi\nk:1\n"], finish: true }],
  },
  {
    name: "control-demux",
    modes: ["walk", "addressable"],
    demuxControl: true,
    steps: [{ chunks: ["#!xaiop/ack/v1\n{}\nk:1\n"], finish: true }],
  },
  {
    name: "bom-split",
    modes: ["walk", "addressable"],
    compareParseSync: true,
    wireHex: "efbbbf6b3a310a",
    steps: [{ chunksHex: ["efbb", "bf6b3a310a"], finish: true }],
  },
  {
    name: "later-wins",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\n>meta\nname:one\n.\n>meta\nname:two\n"], finish: true }],
  },
  {
    name: "locate",
    modes: ["addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\n>meta\nname:one\n<\n=meta\nname:two\n"], finish: true }],
  },
  {
    name: "orders-select-delete",
    modes: ["addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [
      {
        chunks: [
          ">\n>orders-\n>\nid:A1\nstatus:pending\n<\n>\nid:A2\nstatus:pending\n<\n.\n@orders\n?id:A2\nstatus:shipped\n.\n@orders\n?id:A1\n&\n",
        ],
        finish: true,
      },
    ],
  },
  {
    name: "broadcast",
    modes: ["addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [
      {
        chunks: [
          ">\n>a\n>detail\nx:1\n<\n<\n>b\n>detail\nx:1\n<\n<\n!detail\ny:2\n",
        ],
        finish: true,
      },
    ],
  },
  {
    name: "walk-rejects-address",
    modes: ["walk"],
    steps: [{ chunks: ["=meta\n"], finish: false }],
  },
  {
    name: "walk-rejects-exact",
    modes: ["walk"],
    steps: [{ chunks: ["@meta\n"], finish: false }],
  },
  {
    name: "walk-rejects-broadcast",
    modes: ["walk"],
    steps: [{ chunks: ["!detail\n"], finish: false }],
  },
  {
    name: "walk-rejects-select",
    modes: ["walk"],
    steps: [{ chunks: ["?0\n"], finish: false }],
  },
  {
    name: "walk-rejects-delete",
    modes: ["walk"],
    steps: [{ chunks: ["&meta\n"], finish: false }],
  },
  {
    name: "inline-descend",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\n>a>b\nk:1\n"], finish: true }],
  },
  {
    name: "finish-open-content",
    modes: ["walk", "addressable"],
    compareParseSync: true,
    steps: [{ chunks: ["text:hi"], finish: true }],
  },
  {
    name: "symbol-keys",
    modes: ["walk", "addressable"],
    symbolKeys: true,
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\n>\u001f@id\n\u001f#k:1\n"], finish: true }],
  },
  {
    name: "append-array-across-phase",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\n>tags-\n:a\n.\n>tags-\n:b\n"], finish: true }],
  },
  {
    name: "lone-cr",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\rk:v\r"], finish: true }],
  },
  {
    name: "cr-lf-split",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\r", "\nk:v\r\n"], finish: true }],
  },
  {
    name: "escape-cr-slash",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [
      { chunks: ["text:a\\"], finish: false },
      { chunks: ["r\\"], finish: false },
      { chunks: ["\\b\n"], finish: true },
    ],
  },
  {
    name: "escape-one-push",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: ["text:a\\r\\\\b\n"], finish: true }],
  },
  {
    name: "emoji-split",
    modes: ["walk", "addressable"],
    compareParseSync: true,
    steps: [{ chunksHex: ["746578743a", "f0", "9f", "98", "800a"], finish: true }],
  },
  {
    name: "emoji-truncated",
    modes: ["walk", "addressable"],
    steps: [{ chunksHex: ["746578743af09f"], finish: true }],
  },
  {
    name: "utf8-overlong",
    modes: ["walk", "addressable"],
    steps: [{ chunksHex: ["c0af"], finish: false }],
  },
  {
    name: "utf8-surrogate",
    modes: ["walk", "addressable"],
    steps: [{ chunksHex: ["eda080"], finish: false }],
  },
  {
    name: "utf8-bad-continuation",
    modes: ["walk", "addressable"],
    steps: [{ chunksHex: ["e420"], finish: false }],
  },
  {
    name: "utf8-invalid-after-text",
    modes: ["walk", "addressable"],
    steps: [
      { chunks: ["text:a"], finish: false },
      { chunksHex: ["ff"], finish: false },
    ],
  },
  {
    name: "utf8-invalid-inside-chunk",
    modes: ["walk", "addressable"],
    steps: [{ chunksHex: ["746578743a61ff"], finish: false }],
  },
  {
    name: "bom-false-prefix",
    modes: ["walk", "addressable"],
    steps: [{ chunksHex: ["efbb", "6b3a310a"], finish: false }],
  },
  {
    name: "scalars",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [
      {
        chunks: [">\nok:true\nno:false\nnil:null\npi:1.5\nneg:-2\nempty:\n"],
        finish: true,
      },
    ],
  },
  {
    name: "one-push-lines",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: ["a:hi\nb:yo\n"], finish: true }],
  },
  {
    name: "empty-chunk",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [
      { chunks: ["a:"], finish: false },
      { chunks: [""], finish: false },
      { chunks: ["1\n"], finish: true },
    ],
  },
  {
    name: "forced-gap-split",
    modes: ["walk", "addressable"],
    compareParseSync: true,
    steps: [{ chunks: ["n:", "  12\n"], finish: true }],
  },
  {
    name: "tab-after-colon",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: ["n:\t1\n"], finish: true }],
  },
  {
    name: "hashbang-annotation",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: ["#!note\nk:1\n"], finish: true }],
  },
  {
    name: "control-split",
    modes: ["walk", "addressable"],
    demuxControl: true,
    splitStable: true,
    steps: [
      { chunks: ["#!xaiop/ack/v1\n"], finish: false },
      { chunks: ["{}\nk:1\n"], finish: true },
    ],
  },
  {
    name: "control-finish-empty-body",
    modes: ["walk", "addressable"],
    demuxControl: true,
    splitStable: true,
    steps: [{ chunks: ["#!xaiop/ack/v1\n"], finish: true }],
  },
  {
    name: "pop-enter",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: [">\n>a\nk:1\n<b\nx:2\n"], finish: true }],
  },
  {
    name: "nested-array",
    modes: ["walk", "addressable"],
    splitStable: true,
    compareParseSync: true,
    steps: [{ chunks: ["-\n-\n:1\n"], finish: true }],
  },
  {
    name: "colon-at-object",
    modes: ["walk", "addressable"],
    expectParseSyncError: true,
    steps: [{ chunks: [">\n:a\n"], finish: false }],
  },
  {
    name: "at-inside-name",
    modes: ["walk", "addressable"],
    expectParseSyncError: true,
    steps: [{ chunks: [">foo@bar\n"], finish: false }],
  },
  {
    name: "structure-drop-escape",
    recover: "structure",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">\nk:ab\\q\nm:2\n"], finish: true }],
  },
  {
    name: "structure-drop-empty",
    recover: "structure",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: ["a:1\n\nb:2\n"], finish: true }],
  },
  {
    name: "structure-skip-enter",
    recover: "structure",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">\n>article\n>bo dy\n>x\nk:1\n<\n<\ntitle:ok\n"], finish: true }],
  },
  {
    name: "structure-dot-ends-skip",
    recover: "structure",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">\n>article\n>bo dy\nk:1\n.\ntitle:ok\n"], finish: true }],
  },
  {
    name: "structure-root-pop",
    recover: "structure",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: ["<\nk:1\n"], finish: true }],
  },
  {
    name: "guess-bare",
    recover: "guess",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: ["hello\n"], finish: true }],
  },
  {
    name: "guess-stack",
    recover: "guess",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">>item\nk:1\n"], finish: true }],
  },
  {
    name: "guess-colon-object",
    recover: "guess",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">\n:12\n"], finish: true }],
  },
  {
    name: "guess-locate",
    recover: "guess",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: ["=meta\nname:a\n"], finish: true }],
  },
  {
    name: "guess-utf8",
    recover: "guess",
    modes: ["walk", "addressable"],
    steps: [{ chunksHex: ["746578743aff610a"], finish: true }],
  },
  {
    name: "structure-address-drop",
    recover: "structure",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: ["=nope\nk:1\n"], finish: true }],
  },
  {
    name: "structure-pop-enter-skip",
    recover: "structure",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">\n>article\nk:1\n<bad name\nx:2\n<\ntitle:ok\n"], finish: true }],
  },
  {
    name: "structure-popenter-neutral",
    recover: "structure",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">\n>article\n>bo dy\n<next\nk:1\n<\ntitle:ok\n"], finish: true }],
  },
  {
    name: "structure-finish-open-skip",
    recover: "structure",
    modes: ["walk", "addressable"],
    steps: [{ chunks: [">\n>article\n>bo dy\nk:1"], finish: true }],
  },
  {
    name: "structure-keeps-array-scalar",
    recover: "structure",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">tags-\n:a\n:b\n"], finish: true }],
  },
  {
    name: "structure-broadcast-drop",
    recover: "structure",
    modes: ["addressable"],
    splitStable: true,
    steps: [
      {
        chunks: [
          ">\n>a\n>detail\nx:1\n<\n<\n>b\n>detail\nx:1\n<\n<\n!detail\n>bo dy\nk:9\n",
        ],
        finish: true,
      },
    ],
  },
  {
    name: "structure-dangling",
    recover: "structure",
    modes: ["walk", "addressable"],
    steps: [{ chunks: ["text:ab\\"], finish: true }],
  },
  {
    name: "structure-crlf-skip",
    recover: "structure",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">\r\n>article\r\n>bo dy\r\nk:1\r\n<\r\ntitle:ok\r\n"], finish: true }],
  },
  {
    name: "guess-bad-escape",
    recover: "guess",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: ["k:ab\\q\n"], finish: true }],
  },
  {
    name: "guess-dangling",
    recover: "guess",
    modes: ["walk", "addressable"],
    steps: [{ chunks: ["text:ab\\"], finish: true }],
  },
  {
    name: "guess-inside-array",
    recover: "guess",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">\n>box-\n>item\nk:1\n"], finish: true }],
  },
  {
    name: "guess-fragment-bare-gt",
    recover: "guess",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: ["a:1\n>\nb:2\n"], finish: true }],
  },
  {
    name: "guess-fragment-bare-dash",
    recover: "guess",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: ["a:1\n-\n:2\n"], finish: true }],
  },
  {
    name: "guess-invalid-name",
    recover: "guess",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">\n>bo dy\nk:1\n"], finish: true }],
  },
  {
    name: "guess-bang-before-tree",
    recover: "guess",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: ["!detail\nk:1\n"], finish: true }],
  },
  {
    name: "guess-question-miss",
    recover: "guess",
    modes: ["addressable"],
    splitStable: true,
    steps: [{ chunks: ["-\n>\nid:A1\n<\n?id:A2\n"], finish: true }],
  },
  {
    name: "guess-legal-untouched",
    recover: "guess",
    modes: ["walk", "addressable"],
    splitStable: true,
    steps: [{ chunks: [">\nk:1\n"], finish: true }],
  },
  {
    name: "guess-utf8-split",
    recover: "guess",
    modes: ["walk", "addressable"],
    steps: [{ chunksHex: ["746578743a", "ff", "610a"], finish: true }],
  },
  {
    name: "guess-garbage",
    recover: "guess",
    modes: ["walk", "addressable"],
    steps: [{ chunks: ["@@@\n"], finish: true }],
  },
  {
    name: "structure-stays-open",
    recover: "structure",
    modes: ["walk", "addressable"],
    steps: [
      { chunks: [">\nk:ab\\q\n"], finish: false },
      { chunks: ["m:2\n"], finish: true },
    ],
  },
  {
    name: "guess-truncated-utf8",
    recover: "guess",
    modes: ["walk", "addressable"],
    steps: [{ chunksHex: ["746578743ae4"], finish: true }],
  },
  {
    name: "guess-index-pad",
    recover: "guess",
    modes: ["addressable"],
    splitStable: true,
    steps: [{ chunks: ["-\n?2\n"], finish: true }],
  },
  {
    name: "guess-amp-noop",
    recover: "guess",
    modes: ["addressable"],
    splitStable: true,
    steps: [{ chunks: [">\n&\nk:1\n"], finish: true }],
  },
  {
    name: "guess-stays-open",
    recover: "guess",
    modes: ["walk", "addressable"],
    steps: [
      { chunks: ["@@@\n"], finish: false },
      { chunks: ["k:1\n"], finish: true },
    ],
  },
  {
    name: "named-inside-array",
    modes: ["walk", "addressable"],
    expectParseSyncError: true,
    steps: [{ chunks: [">tags-\n>item\n"], finish: false }],
  },
];

function chunkBuffers(step) {
  if (step.chunksHex) return step.chunksHex.map((h) => Buffer.from(h, "hex"));
  return step.chunks.map((text) => Buffer.from(text, "utf8"));
}

function runMode(scenario, mode) {
  const parser = new XaiopByteParser({
    mode,
    symbolKeys: scenario.symbolKeys === true,
    demuxControl: scenario.demuxControl === true,
    recover: scenario.recover || "off",
  });
  const steps = [];
  for (const step of scenario.steps) {
    const start = parser.events.length;
    let error = null;
    try {
      for (const buf of chunkBuffers(step)) parser.push(buf);
      if (step.finish) parser.finish();
    } catch (err) {
      error = { code: err.code, line: err.line ?? null };
    }
    const recorded = {
      chunksHex: chunkBuffers(step).map((buf) => buf.toString("hex")),
      finish: step.finish === true,
      events: parser.events.slice(start),
    };
    if (error) recorded.error = error;
    steps.push(recorded);
    if (error) break;
  }
  const out = {
    name: scenario.name,
    modes: scenario.modes,
    symbolKeys: scenario.symbolKeys === true,
    demuxControl: scenario.demuxControl === true,
    splitStable: scenario.splitStable === true,
    compareParseSync: scenario.compareParseSync === true,
    expectParseSyncError: scenario.expectParseSyncError === true,
    recover: scenario.recover || "off",
    steps,
  };
  if (scenario.wireHex) out.wireHex = scenario.wireHex;
  const failed = steps.some((s) => s.error);
  if (!failed && mode === "addressable" && steps.some((s) => s.finish)) {
    out.tree = normTree(parser.value());
  }
  return out;
}

const cases = scenarios.map((scenario) => {
  const primary = scenario.modes.includes("addressable")
    ? "addressable"
    : scenario.modes[0];
  const recorded = runMode(scenario, primary);
  if (scenario.modes.includes("walk") && scenario.modes.includes("addressable")) {
    const walk = runMode(scenario, "walk");
    const a = JSON.stringify(recorded.steps);
    const b = JSON.stringify(walk.steps);
    if (a !== b) {
      throw new Error(`${scenario.name}: walk and addressable events differ`);
    }
  }
  return recorded;
});

const file = join(root, "cases.json");
writeFileSync(file, JSON.stringify({ version: 1, cases }, null, 2) + "\n");
console.log(`wrote ${cases.length} cases to ${file}`);
