import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  DotCheckpointEngine,
  STREAM_MODES,
  STREAM_STATUS,
  TRANSPORT_KIND,
  XaiopStream,
  XaiopWs,
} from "../dist/index.js";

const phase = ">\nk:1\n.\n";

describe("budget watermark", () => {
  test("no limit never notifies", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({
      onChunk() {},
      onBudget() {
        calls++;
      },
    });
    eng.push(phase);
    eng.finish();
    assert.equal(calls, 0);
  });

  test("crossing notifies once until the buffer drops back under", () => {
    const seen = [];
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget(stats) {
        seen.push(stats.length);
      },
    });
    eng.push(">\n");
    assert.deepEqual(seen, []);
    eng.push("k:1\n.\n");
    assert.equal(seen.length, 1);
    assert.ok(seen[0] >= 4);
    eng.push(">\nm:2\n.\n");
    assert.equal(seen.length, 1);
  });

  test("the hook compacts; the next crossing notifies again", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget(stats) {
        calls++;
        if (stats.committedAt > 0) eng.compactCommitted();
      },
    });
    eng.push(phase);
    assert.equal(calls, 1);
    assert.equal(eng.bufferStats().length, 0);
    eng.push(phase);
    assert.equal(calls, 2);
    eng.finish();
    assert.deepEqual(eng.snapshot, { k: 1 });
  });

  test("a notice that does not compact leaves the same tree", () => {
    const plain = new DotCheckpointEngine({ onChunk() {} });
    let calls = 0;
    const watched = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget() {
        calls++;
      },
    });
    plain.push(phase);
    plain.finish();
    watched.push(phase);
    watched.finish();
    assert.equal(calls, 1);
    assert.deepEqual(watched.snapshot, plain.snapshot);
  });

  test("clearBudget stops further notices", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({ onChunk() {} });
    eng.budget(4);
    eng.onBudget(() => {
      calls++;
    });
    eng.push(phase);
    assert.equal(calls, 1);
    eng.clearBudget();
    eng.push(">\nm:2\n.\n");
    assert.equal(calls, 1);
  });

  test("stream forwards the watermark onto the receive buffer", async () => {
    const { chunksOf, waitStatus } = await import("./helpers/stream.js");
    const seen = [];
    const stream = new XaiopStream("raw://budget", {
      modes: [STREAM_MODES.PROMISE, STREAM_MODES.CALLBACK],
      mergeChunkWindow: false,
      budget: 4,
      onBudget(stats) {
        seen.push(stats.length);
        if (stats.committedAt > 0) stream.compactCommitted();
      },
    });
    const done = await stream.send({
      transport: TRANSPORT_KIND.RAW,
      source: chunksOf(">\nk:1\n.\n>\nm:2\n.\n"),
    });
    await waitStatus(stream, STREAM_STATUS.COMPLETED);
    assert.ok(seen.length >= 1);
    assert.deepEqual(done, { k: 1, m: 2 });
  });

  test("length equal to the limit notifies and one under does not", () => {
    const wire = ">\nk:1\n.\n";
    const hit = [];
    const exact = new DotCheckpointEngine({
      budget: wire.length,
      onChunk() {},
      onBudget(stats) {
        hit.push(stats);
      },
    });
    exact.push(wire);
    assert.equal(hit.length, 1);
    assert.equal(hit[0].length, wire.length);
    assert.equal(hit[0].committedAt, wire.length);
    assert.equal(hit[0].pendingBytes, 0);
    assert.equal(hit[0].openPhase, false);

    let missed = 0;
    const under = new DotCheckpointEngine({
      budget: wire.length + 1,
      onChunk() {},
      onBudget() {
        missed++;
      },
    });
    under.push(wire);
    under.finish();
    assert.equal(missed, 0);
    assert.deepEqual(under.snapshot, { k: 1 });
  });

  test("one character at a time crosses on the last character", () => {
    const wire = ">\nk:1\n.\n";
    const seen = [];
    const eng = new DotCheckpointEngine({
      budget: wire.length,
      onChunk() {},
      onBudget(stats) {
        seen.push(stats.length);
      },
    });
    for (let i = 0; i < wire.length - 1; i++) eng.push(wire[i]);
    assert.deepEqual(seen, []);
    assert.equal(eng.bufferStats().length, wire.length - 1);
    eng.push(wire[wire.length - 1]);
    assert.deepEqual(seen, [wire.length]);
  });

  test("a non-ascii value uses the same length unit as bufferStats", () => {
    const wire = ">\nk:你\n.\n";
    let hit = 0;
    let miss = 0;
    const exact = new DotCheckpointEngine({
      budget: wire.length,
      onChunk() {},
      onBudget() {
        hit++;
      },
    });
    exact.push(wire);
    const above = new DotCheckpointEngine({
      budget: wire.length + 1,
      onChunk() {},
      onBudget() {
        miss++;
      },
    });
    above.push(wire);
    assert.equal(hit, 1);
    assert.equal(miss, 0);
    assert.equal(exact.bufferStats().length, wire.length);
  });

  test("an open line reports pending bytes and a later close does not notify again", () => {
    const seen = [];
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget(stats) {
        seen.push(stats);
      },
    });
    eng.push(">\nk:hello");
    assert.equal(seen.length, 1);
    assert.equal(seen[0].committedAt, 0);
    assert.equal(seen[0].pendingBytes, seen[0].length);
    assert.equal(seen[0].openPhase, true);
    eng.push("\n.\n");
    eng.finish();
    assert.equal(seen.length, 1);
    assert.deepEqual(eng.snapshot, { k: "hello" });
  });

  test("empty input and a non-positive limit stay quiet", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({
      budget: 1,
      onChunk() {},
      onBudget() {
        calls++;
      },
    });
    eng.push("");
    assert.equal(calls, 0);
    for (const limit of [0, -1, NaN, Infinity, "9"]) {
      eng.budget(limit);
      eng.push(phase);
    }
    assert.equal(calls, 0);
    assert.throws(() => eng.onBudget(null), /function/);
  });

  test("every hook sees the stats from before a compact inside the notice", () => {
    const seen = [];
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
    });
    eng.onBudget((stats) => {
      seen.push(stats.length);
      eng.compactCommitted();
    });
    eng.onBudget((stats) => {
      seen.push(stats.length);
    });
    eng.push(phase);
    assert.deepEqual(seen, [phase.length, phase.length]);
    assert.equal(eng.bufferStats().length, 0);
  });

  test("compact outside the hook arms the next crossing", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget() {
        calls++;
      },
    });
    eng.push(phase);
    assert.equal(calls, 1);
    eng.compactCommitted();
    eng.push(phase);
    assert.equal(calls, 2);
    eng.finish();
    assert.deepEqual(eng.snapshot, { k: 1 });
  });

  test("a tail that stays over the limit does not notify again", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget(stats) {
        calls++;
        if (stats.committedAt > 0) eng.compactCommitted();
      },
    });
    eng.push(">\na:1\n.\nk:" + "x".repeat(20));
    assert.equal(calls, 1);
    assert.ok(eng.bufferStats().length >= 4);
    eng.push("y\n.\n");
    assert.equal(calls, 1);
  });

  test("a push inside the hook does not nest another notice", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget() {
        calls++;
        if (calls === 1) eng.push(">\nm:2\n.\n");
      },
    });
    eng.push(phase);
    eng.finish();
    assert.equal(calls, 1);
    assert.deepEqual(eng.snapshot, { k: 1, m: 2 });
  });

  test("a throwing hook consumes that crossing", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget() {
        calls++;
        throw new Error("budget-stop");
      },
    });
    assert.throws(() => eng.push(phase), /budget-stop/);
    eng.push(">\nm:2\n.\n");
    eng.finish();
    assert.equal(calls, 1);
    assert.deepEqual(eng.snapshot, { k: 1, m: 2 });
  });

  test("a compact refused by history consumes that crossing and keeps the tree", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({
      budget: 4,
      historySnapshot: true,
      onChunk() {},
      onBudget() {
        calls++;
        eng.compactCommitted();
      },
    });
    assert.throws(() => eng.push(phase), /history/);
    eng.push(">\nm:2\n.\n");
    eng.finish();
    assert.equal(calls, 1);
    assert.deepEqual(eng.snapshot, { k: 1, m: 2 });
  });

  test("a hook registered after the buffer is already over runs once", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({ onChunk() {} });
    eng.push(phase);
    eng.budget(phase.length);
    eng.onBudget(() => {
      calls++;
    });
    assert.equal(calls, 1);
    eng.onBudget(() => {
      calls++;
    });
    assert.equal(calls, 1);
  });

  test("raising the limit above the buffer waits for the next crossing", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget() {
        calls++;
      },
    });
    eng.push(phase);
    eng.budget(100);
    assert.equal(calls, 1);
    eng.push(">\nk:" + "a".repeat(100) + "\n.\n");
    assert.equal(calls, 2);
  });

  test("lowering the limit while still over does not notify again", () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget() {
        calls++;
      },
    });
    eng.push(phase);
    eng.budget(2);
    eng.push(">\nm:2\n.\n");
    assert.equal(calls, 1);
  });

  test("a hook return value does not compact", () => {
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget() {
        return "compact";
      },
    });
    eng.push(phase);
    assert.equal(eng.bufferStats().length, phase.length);
  });

  test("stream processing off notifies before the commit and finish stays quiet", () => {
    const seen = [];
    const eng = new DotCheckpointEngine({
      budget: 4,
      streamProcessing: false,
      onChunk() {},
      onBudget(stats) {
        seen.push(stats.committedAt);
      },
    });
    eng.push(phase);
    assert.deepEqual(seen, [0]);
    eng.finish();
    assert.deepEqual(seen, [0]);
    assert.deepEqual(eng.snapshot, { k: 1 });
  });

  test("pushAsync and finish share one notice", async () => {
    let calls = 0;
    const eng = new DotCheckpointEngine({
      budget: 4,
      onChunk() {},
      onBudget() {
        calls++;
      },
    });
    const pending = eng.pushAsync(phase);
    eng.finish();
    await pending;
    assert.equal(calls, 1);
    assert.deepEqual(eng.snapshot, { k: 1 });
  });

  test("a split stream chunk notifies on the exact limit once", async () => {
    const { chunksOf, waitStatus } = await import("./helpers/stream.js");
    const wire = ">\nk:1\n.\n";
    const seen = [];
    const stream = new XaiopStream("raw://budget-edge", {
      modes: [STREAM_MODES.PROMISE, STREAM_MODES.CALLBACK],
      mergeChunkWindow: false,
      budget: wire.length,
      onBudget(stats) {
        seen.push(stats);
      },
    });
    const done = await stream.send({
      transport: TRANSPORT_KIND.RAW,
      source: chunksOf(wire.slice(0, -1), wire.slice(-1), ">\nm:2\n.\n"),
    });
    await waitStatus(stream, STREAM_STATUS.COMPLETED);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].length, wire.length);
    assert.equal(seen[0].pendingBytes, seen[0].length - seen[0].committedAt);
    assert.deepEqual(done, { k: 1, m: 2 });
  });

  test("websocket client notifies once for a crossing frame", async () => {
    const hub = await XaiopWs.listen({ port: 0, host: "127.0.0.1" });
    const seen = [];
    const serverReady = new Promise((resolve) => {
      hub.onConnection((conn) => resolve(conn));
    });
    try {
      const client = await XaiopWs.connect(hub.url(), {
        mergeChunkWindow: false,
        budget: 4,
        onBudget(stats) {
          seen.push(stats.length);
        },
      });
      const server = await serverReady;
      assert.equal(server.pushWire(phase), true);
      await new Promise((r) => setTimeout(r, 40));
      assert.equal(server.pushWire(">\nm:2\n.\n"), true);
      await new Promise((r) => setTimeout(r, 40));
      assert.deepEqual(seen, [phase.length]);
      assert.deepEqual(client.getCommittedSnapshot(), { k: 1, m: 2 });
      client.abort();
    } finally {
      await hub.close();
    }
  });
});
