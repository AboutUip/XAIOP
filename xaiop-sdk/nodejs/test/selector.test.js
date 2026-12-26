import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import {
  encodeSync, parseSync, TYPE, XaiopFragment, XaiopSelector, XaiopSelectorError, XaiopSyntaxError,
} from "../dist/index.js";

const corpus = (folder) => JSON.parse(readFileSync(new URL(`../../conformance/${folder}/cases.json`, import.meta.url))).cases;
const modes = ["all", "data"];

function collect(paths, options, chunks) {
  const events = [];
  const selector = new XaiopSelector(options);
  paths.forEach((path, index) => selector.subscribe(path, {
    onValue(value, { phase, line, boundary }) { events.push({ index, phase, line, boundary, value }); },
    onMissing({ phase, line, boundary }) { events.push({ index, phase, line, boundary, missing: true }); },
  }));
  for (const chunk of chunks) selector.push(chunk);
  selector.finish();
  return events;
}

function project(root, path) {
  let value = root;
  for (const part of path) {
    if (value == null || typeof value !== "object" ||
        (Array.isArray(value) ? typeof part !== "number" : typeof part !== "string") || !Object.hasOwn(value, part)) {
      return undefined;
    }
    value = value[part];
  }
  return value;
}

function document(wire, options) {
  const value = parseSync(wire, options);
  return value instanceof XaiopFragment ? value.entries : value;
}

function reference(wire, paths, options) {
  const lines = wire.split(/\r\n|\r|\n/);
  while (lines.at(-1) === "") lines.pop();
  const events = [];
  const present = new Set();
  let phase = 0;
  for (const [i, text] of lines.entries()) {
    const logical = i === 0 ? text.replace(/^\uFEFF/, "") : text;
    const dot = logical === ".";
    if (!dot && i !== lines.length - 1) continue;
    const root = document(lines.slice(0, i + 1).join("\n"), options);
    const boundary = dot ? "dot" : "eof";
    const line = i + 1;
    phase++;
    for (const [index, path] of paths.entries()) {
      const value = project(root, path);
      if (value !== undefined) {
        present.add(index);
        events.push({ index, phase, line, boundary, value });
      } else if (present.delete(index)) {
        events.push({ index, phase, line, boundary, missing: true });
      }
    }
  }
  return events;
}

function* byteChunks(wire, size) {
  const bytes = Buffer.from(wire);
  for (let i = 0; i < bytes.length; i += size) yield bytes.subarray(i, i + size);
}

for (const fixture of corpus("selector")) {
  for (const operators of fixture.modes) {
    test(`selector fixture ${operators}: ${fixture.id}`, () => {
      const options = { operators, symbolKeys: fixture.symbolKeys };
      assert.deepEqual(reference(fixture.wire, fixture.paths, options), fixture.events);
      for (const chunks of [[fixture.wire], fixture.wire.split(""), byteChunks(fixture.wire, 1), byteChunks(fixture.wire, 7)]) {
        assert.deepEqual(collect(fixture.paths, options, chunks), fixture.events);
      }
    });
  }
}

for (const fixture of corpus("protocol-0.8")) {
  if (fixture.kind === "generate") continue;
  test(`selector all: protocol 0.8 ${fixture.id}`, () => {
    const options = { symbolKeys: fixture.symbolKeys };
    if (fixture.kind !== "parse") {
      const wire = fixture.wire ?? `${fixture.prefix}${fixture.line}`;
      assert.throws(() => collect([[]], options, byteChunks(wire, 3)), XaiopSyntaxError);
      return;
    }
    const root = document(fixture.wire, options);
    const paths = Object.keys(root).slice(0, 5).flatMap((key) => {
      const part = Array.isArray(root) ? Number(key) : key;
      return [[part], [part, 0], [part, "name"]];
    });
    for (const selection of [paths, [[]]]) {
      assert.deepEqual(collect(selection, options, byteChunks(fixture.wire, 3)), reference(fixture.wire, selection, options));
    }
  });
}

test("selector data: seeded sparse projections against parseSync, including reopens and replacements", () => {
  let seed = 582;
  const pick = (n) => ((seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0) >>> 8) % n;
  const scalar = () => [null, false, true, 42, -3.25, "01", "", "é😀\\\r\n:?"][pick(8)];
  const obj = () => ({ name: scalar(), nested: { 1: scalar() }, rows: [scalar(), { id: scalar() }] });
  for (let i = 0; i < 48; i++) {
    const doc = { ignore: obj(), profile: obj(), rows: [scalar(), obj(), [scalar(), scalar()]] };
    const initial = encodeSync(doc, { dotPolicy: "none" });
    const later = [".", "@profile>rows", ":append", ".", "profile:gone", ".", "@profile>rows", "id:8"];
    const wire = `\uFEFF${initial}${later.join(i % 2 ? "\r\n" : "\n")}`;
    const paths = [["profile", "name"], ["profile", "nested", "1"], ["profile", "rows", 2],
      ["rows", 1, "rows", 1, "id"], ["rows", 2, pick(2)], ["ignore", "name"], ["profile", "rows", "id"]];
    for (const selection of [paths, [[], ...paths]]) {
      const options = { operators: "data" };
      assert.deepEqual(collect(selection, options, byteChunks(wire, 1 + pick(19))), reference(wire, selection, options));
    }
  }
});

for (const operators of modes) {
  test(`${operators}: fragments, root kind, lone BOM, line breaks and phase boundaries`, () => {
    for (const wire of ["\r\n", "", ".\n.\r\n\r", "\uFEFF.\r#note\r", "\uFEFF\uFEFFa:1", "root:yes\r>obj\rvalue:line\\rnext", "\uFEFF-\r\n:1\r\n-\r\n:true\r\n.\r"]) {
      const paths = [[], ["root"], ["\uFEFFa"], [1, 0]];
      assert.deepEqual(collect(paths, { operators }, byteChunks(wire, 1)), reference(wire, paths));
    }
    assert.throws(() => collect([[]], { operators }, ["\uFEFF"]), (e) => e instanceof XaiopSyntaxError && e.line === 1);
  });

  test(`${operators}: strict validation even outside the selected branch`, () => {
    for (const [wire, line] of [
      [">\n>ignore\na:\\q\n", 3], [">\n>ignore\na:trailing\\", 3], [">\n\r\nname:x\n", 2],
      [">\n>bad label\n", 2], [">\n@missing>>key\n", 2], [">\n:invalid\n", 2], [">\n<\n", 2],
      [">\n>ignore-\n>named\n", 3], [">\n>ignore\n-\n", 3],
    ]) {
      for (const chunks of [[wire], byteChunks(wire, 1)]) {
        assert.throws(() => collect([["only"]], { operators }, chunks), (e) => e instanceof XaiopSyntaxError && e.line === line);
      }
    }
    for (const bytes of [[0xff], [0xe4, 0xbd]]) {
      assert.throws(() => collect([["only"]], { operators }, [Buffer.from(">\nignore:"), Uint8Array.from(bytes)]), { code: "utf8", line: 2 });
    }
  });

  test(`${operators}: immutable exact paths and isolated subtree handlers`, () => {
    const paths = ["profile"];
    const seen = [];
    const selector = new XaiopSelector({ operators })
      .subscribe(paths, {
        map(value, ctx) {
          assert.ok(Object.isFrozen(ctx) && Object.isFrozen(ctx.path));
          value.name += "!";
          return value.name;
        },
        onValue(value) { seen.push(value); },
      })
      .subscribe(["profile"], { onValue(value) { seen.push(value); } })
      .subscribe(["profile", "name"], { onValue(value) { seen.push(value); } });
    paths[0] = "unrelated";
    selector.push(">\n>profile\nname:Ada\n.\n@profile\nname:Grace\n.\n").finish();
    assert.deepEqual(seen, ["Ada!", { name: "Ada" }, "Ada", "Grace!", { name: "Grace" }, "Grace"]);
  });

  test(`${operators}: types, unions, no coercion, all phases, and handled type failures`, () => {
    const errors = [];
    const seen = [];
    const selector = new XaiopSelector({ operators })
      .subscribe(["price"], {
        type: "number", onValue(value) { seen.push(value); }, onError(error) { errors.push(error); },
      })
      .subscribe(["price"], {
        type: [TYPE.INT, "number", "string"], map: Number, onValue(value) { seen.push(value * 2); },
      })
      .subscribe(["rows"], { type: "array<object<id:int>>", onValue(value) { seen.push(value); } });
    selector.push(">\nprice: 42\n>rows-\nid:1\n.\nprice:1.25\n.\n").finish();
    assert.deepEqual(seen, [84, [{ id: 1 }], 1.25, 2.5, [{ id: 1 }]]);
    assert.equal(errors.length, 1);
    assert.ok(errors[0] instanceof XaiopSelectorError);
    assert.deepEqual([errors[0].code, errors[0].line, errors[0].phase, errors[0].path], ["type", 5, 1, ["price"]]);
    for (const [type, content] of [["null", "null"], ["boolean", "false"], ["string", ""], ["float", "1.25"], ["int", "-0"]]) {
      new XaiopSelector({ operators }).subscribe(["v"], { type, onValue() {} }).push(`v:${content}`).finish();
    }
  });

  test(`${operators}: first value uses committed state; overlapping paths stay live`, () => {
    const seen = [];
    new XaiopSelector({ operators })
      .subscribe(["items"], { take: "first", onValue(value) { seen.push(["array", value]); } })
      .subscribe(["items", 0, "name"], { onValue(value) { seen.push(["leaf", value]); } })
      .subscribe(["items", 1], { take: "first", onValue(value) { seen.push(["once", value]); } })
      .push(">\n.\n>items-\n>\nname:Draft\nname:Final\n<\n:null\n.\n@items\n:next\n.\n")
      .finish();
    assert.deepEqual(seen, [["array", [{ name: "Final" }, null]], ["leaf", "Final"], ["once", null], ["leaf", "Final"]]);
  });

  test(`${operators}: constant compares raw snapshots, detects disappearance and keeps its baseline`, () => {
    const errors = [];
    const seen = [];
    new XaiopSelector({ operators })
      .subscribe(["meta"], {
        constant: "verify", type: "object", map(value) { value.version += 10; return value.version; },
        onValue(value) { seen.push(value); }, onError(error) { errors.push([error.code, error.phase]); },
      })
      .subscribe(["meta", "version"], { constant: "verify", onValue() {}, onError(error) { errors.push([error.code, error.phase]); } })
      .push(">\n>meta\nversion:1\nname:a\n.\nmeta:gone\n.\n>meta\nname:a\nversion:1\n.\n@meta\nversion:2\n.\n@meta\nversion:1")
      .finish();
    assert.deepEqual(seen, [11, 11, 11]);
    assert.deepEqual(errors, [["type", 2], ["constant", 2], ["constant", 4], ["constant", 4]]);
  });

  test(`${operators}: handled mapper error retries first delivery and does not stop siblings`, () => {
    const seen = [];
    const cause = new Error("map rejected");
    new XaiopSelector({ operators })
      .subscribe(["name"], {
        take: "first", map(value) { if (value === "bad") throw cause; return value; },
        onError(error) { assert.equal(error.cause, cause); seen.push(error.code); },
        onValue(value) { seen.push(`first:${value}`); },
      })
      .subscribe(["name"], { onValue(value) { seen.push(value); } })
      .push("name:bad\n.\nname:ok\n.\nname:new\n.\n").finish();
    assert.deepEqual(seen, ["handler", "bad", "first:ok", "ok", "new"]);
  });

  test(`${operators}: own JSON keys survive selection, snapshots and later reentry`, () => {
    const wire = ">\n>__proto__\nprivate:1\n.\n@__proto__\nprivate:2\n.\n";
    const expected = JSON.parse('{"__proto__":{"private":2}}');
    assert.deepEqual(document(wire), expected);
    const seen = collect([[], ["__proto__", "private"], ["toString"]], { operators }, [wire]);
    assert.deepEqual(seen.at(-2).value, expected);
    assert.equal(seen.at(-1).value, 2);
    assert.equal(Object.prototype.private, undefined);
  });
}

test("data fails at an unsupported operator, never silently degrades, and closes the selector", () => {
  for (const operator of ["=items", "!items", "?0", "&items", "+0", "~keep>>other", "^keep>>other",
    "%keep>other", "'addr value", ">'addr", "@items>?0", "@items>'addr"]) {
    const seen = [];
    const selector = new XaiopSelector({ operators: "data" })
      .subscribe(["keep"], { onValue(value) { seen.push(value); } });
    const source = `>\nkeep:1\n.\n>items-\n${operator}\n`;
    assert.throws(() => selector.push(source), { code: "unsupported-operator", line: 5 });
    assert.deepEqual(seen, [1]);
    assert.throws(() => selector.finish(), { code: "closed" });
  }
  assert.deepEqual(collect([["'key", "name"]], { operators: "data" }, [">\n>'key\nname:ok"]).map((ev) => ev.value), ["ok"]);
});

test("data releases retired subtrees while preserving array shape and position for remaining subscriptions", () => {
  const seen = [];
  new XaiopSelector({ operators: "data" })
    .subscribe([], { take: "first", onValue(tree) { seen.push(tree); } })
    .subscribe(["rows", 2], { take: "first", onValue(value) { seen.push(value); } })
    .subscribe(["rows", 3], { onValue(value) { seen.push(value); } })
    .push(">\n>unused-\n:original\n.\n>rows-\n>\nlarge:ignore\n<\n:discard\n.\n@unused\n:must-still-be-an-array\n.\n@rows\n:once\n.\n@rows\n:live\n.\n")
    .finish();
  assert.deepEqual(seen, [{ unused: ["original"] }, "once", "live"]);

  const values = [];
  new XaiopSelector({ operators: "data" })
    .subscribe(["a"], { take: "first", onValue(value) { values.push(value); } })
    .subscribe(["a", 1], { onValue(value) { values.push(value); } })
    .push(">\n>a-\n>\ntext:off-path-object\n.\n@a\n:live\n.\n").finish();
  assert.deepEqual(values, [[{ text: "off-path-object" }], "live"]);
});

test("data compacts a retired whole-array subscription even when an overlapping index retires first", () => {
  const wire = [">", ">rows-", "first:1", "-", ":null", "<", ">", "name:a", "<", ".",
    "@rows", "name:b", ".", "@rows", ":4", "."].join("\n");
  const first = [["rows", 0], ["rows", 1], ["rows"]];
  const rest = [["rows", 2, "name"], ["rows", 3], ["rows", 4]];
  for (const paths of [first, [...first].reverse()]) {
    const values = [];
    const selector = new XaiopSelector({ operators: "data" });
    for (const path of paths) selector.subscribe(path, { take: "first", onValue(value) { values.push(value); } });
    for (const path of rest) selector.subscribe(path, { onValue(value) { values.push(value); } });
    for (const chunk of byteChunks(wire, 1)) selector.push(chunk);
    selector.finish();
    const baseline = reference(wire, [...paths, ...rest])
      .filter(({ index, phase }) => index >= paths.length || phase === 1).map(({ value }) => value);
    assert.deepEqual(values, baseline);
  }
});

test("data keeps full array snapshots isolated across subscriptions and appends", () => {
  const snapshots = [];
  const selector = new XaiopSelector({ operators: "data" })
    .subscribe(["rows"], { onValue(value) { value[0].id = 99; value.push("local"); } })
    .subscribe(["rows"], { onValue(value) { snapshots.push(value); } });
  selector.push(">\n>rows-\nid:1\n.\n");
  selector.push("@rows\n:null\n.\n").finish();
  assert.deepEqual(snapshots, [[{ id: 1 }], [{ id: 1 }, null]]);
});

test("data skips detached array elements but validates their shape and returns to the right subscription", () => {
  const wire = [">", ">rows-", ">", ">ignored-", "-", ":no", "<", "<nested", "name:no",
    "@rows", ">", "name:yes", ".", "@rows", ":more", "."].join("\r\n");
  const paths = [["rows", 1, "name"], ["rows", 2]];
  const expected = reference(wire, paths);
  for (const chunks of [[wire], wire.split(""), byteChunks(wire, 1)]) {
    assert.deepEqual(collect(paths, { operators: "data" }, chunks), expected);
  }
  const bad = ">\n>rows-\n>\n>other-\n>invalid\n";
  assert.throws(() => collect(paths, { operators: "data" }, [bad]), (e) => e instanceof XaiopSyntaxError && e.line === 5);
});

test("data matches one compiled key exactly and still tracks overwrites of other named containers", () => {
  const wire = [">", ">profile", "names:ignore", "name:ok", "name :ignore", ">other-", ":old", ".",
    "@profile", "other:replace", "@profile>other", "field:as-object", "<", "name:final", "."].join("\n");
  const paths = [["profile", "name"]];
  const options = { operators: "data" };
  assert.deepEqual(collect(paths, options, [wire]), reference(wire, paths));
  // If the scalar overwrite was dropped, @ would re-enter the old array and
  // `>nested` would be illegal there.
  const shape = wire.replace("field:as-object", ">nested\n<");
  assert.deepEqual(collect(paths, options, byteChunks(shape, 1)), reference(shape, paths));
  const manyPhases = `.\n`.repeat(4096) + "name:last\n.";
  assert.deepEqual(collect([["name"]], options, [manyPhases]), [
    { index: 0, phase: 4097, line: 4098, boundary: "dot", value: "last" },
  ]);
});

test("selector validates registration and lifecycle options without consuming the document", () => {
  assert.throws(() => new XaiopSelector({ operators: "auto" }), TypeError);
  const selector = new XaiopSelector();
  const onValue = () => {};
  for (const path of ["x", [-1], [1.1], [NaN], [Infinity], [null], Array(1)]) {
    assert.throws(() => selector.subscribe(path, { onValue }), TypeError);
  }
  for (const options of [{}, { onValue, take: "last" }, { onValue, type: [] }, { onValue, type: "unknown" },
    { onValue, take: "first", constant: "verify" }, { onValue, map: false }, { onValue, constant: true }]) {
    assert.throws(() => selector.subscribe(["x"], options), TypeError);
  }
  selector.push("").subscribe(["x"], { onValue }).push("x:1");
  assert.throws(() => selector.subscribe(["late"], { onValue }), TypeError);
  assert.throws(() => selector.push(Buffer.of(10)), TypeError);
  selector.push("\n.\n").finish();
  assert.throws(() => selector.push("x:2"), { code: "closed" });
});

test("selector rejects asynchronous and reentrant callbacks and reports terminal errors", () => {
  for (const callback of [async () => {}, async () => { throw new Error("rejected"); }]) {
    const selector = new XaiopSelector().subscribe(["x"], { map: callback, onValue: assert.fail });
    assert.throws(() => selector.push("x:1\n.\n"), { code: "handler", line: 2 });
    assert.throws(() => selector.finish(), { code: "closed" });
  }
  const selector = new XaiopSelector().subscribe(["x"], { onValue: () => selector.push("x:2") });
  assert.throws(() => selector.push("x:1\n.\n"), (error) => error.code === "handler" && error.cause.code === "busy");
  assert.throws(() => new XaiopSelector().subscribe(["x"], { type: "boolean", onValue: assert.fail }).push("x:1").finish(), { code: "type", line: 1 });
});

test("data does not buffer ignored, retired, or annotation lines larger than the JS heap budget", () => {
  const entry = new URL("../dist/index.js", import.meta.url).href;
  const child = spawnSync(process.execPath, ["--max-old-space-size=40", "--input-type=module", "-e", `
    import assert from 'node:assert/strict';
    import { XaiopSelector } from ${JSON.stringify(entry)};
    const values = [];
    const s = new XaiopSelector({operators: 'data'}).subscribe(['name'], {take: 'first', onValue: v => values.push(v)});
    const chunk = Buffer.alloc(128 * 1024, 'x');
    s.push(Buffer.from('>\\nname:ok\\nignore:'));
    for (let i = 0; i < 640; i++) s.push(chunk);
    s.push(Buffer.from('\\n.\\nname:'));
    for (let i = 0; i < 640; i++) s.push(chunk);
    s.push(Buffer.from('\\n#'));
    for (let i = 0; i < 640; i++) s.push(chunk);
    s.push(Buffer.from('\\n.\\n')).finish();
    assert.deepEqual(values, ['ok']);
  `], { encoding: "utf8", timeout: 15000, windowsHide: true });
  assert.ifError(child.error);
  assert.equal(child.status, 0, child.stderr);
});
