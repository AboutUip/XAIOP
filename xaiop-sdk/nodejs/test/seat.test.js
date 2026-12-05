import assert from "node:assert/strict";
import { describe, test } from "node:test";
import {
  encodeSeqFrame,
  encodeSliceFrame,
  ResumeWireLog,
  XaiopSession,
} from "../dist/index.js";

function consumer() {
  const errors = [];
  const session = new XaiopSession({
    seats: true,
    sessionId: "sess",
    onSeatError(err) {
      errors.push(err.code);
    },
  });
  session.ingest(session.helloFrame());
  return { session, errors };
}

function hello(session, id, path, extra = {}) {
  return encodeSliceFrame({
    op: "hello",
    sessionId: session.sessionId,
    id,
    path,
    parent: null,
    role: "producer",
    epoch: 0,
    endpointToken: `tok-${id}`,
    ...extra,
  });
}

function seq(session, id, n) {
  return encodeSliceFrame({ op: "seq", sessionId: session.sessionId, id, seq: n });
}

describe("seats", () => {
  test("classic mode does not advertise slice", () => {
    const session = new XaiopSession();
    assert.equal(session.capabilities().includes("xaiop/slice/v1"), false);
  });

  test("spine phase closes steady", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [] , { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\nk:ab\n.\n");
    assert.equal(session.spine.state, "steady");
    assert.equal(session.spine.logSeq, 1);
    assert.deepEqual(session.spine.value(), { k: "ab" });
  });

  test("seq gap does not apply the phase", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 3));
    session.ingest(">\nk:ab\n.\n");
    assert.ok(errors.includes("SLICE_SEQ_GAP"));
    assert.equal(session.spine.logSeq, 0);
  });

  test("duplicate hello is idempotent and a conflicting hello is refused", () => {
    const { session, errors } = consumer();
    const frame = hello(session, "a", ["p1"]);
    session.ingest(frame);
    session.ingest(frame);
    session.ingest(hello(session, "a", ["p2"]));
    assert.ok(errors.includes("SLICE_HELLO_CONFLICT"));
    assert.deepEqual(session.seat(["p1"]).path, ["p1"]);
    assert.equal(session.seat(["p2"]), undefined);
  });

  test("prefix path is rejected", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(hello(session, "b", ["a", "b"]));
    assert.ok(errors.includes("SEAT_PATH_CONFLICT"));
  });

  test("join waits for every named seat and then latches", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(hello(session, "a", ["p1"]));
    session.ingest(hello(session, "b", ["p2"]));
    const job = session.join({ paths: [["p1"], ["p2"]], logSeq: 1 });
    assert.equal(job.status, "pending");
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    assert.equal(job.status, "pending");
    session.ingest(seq(session, "b", 1));
    session.ingest(">\nm:2\n.\n");
    assert.equal(job.status, "satisfied");
    const result = job.result();
    assert.equal(result.length, 2);
    session.ingest(seq(session, "a", 2));
    session.ingest(">\nk:9\n.\n");
    assert.equal(job.status, "satisfied");
    assert.equal(result[0].value.k, 1);
  });

  test("join cut 0 is rejected", () => {
    const session = new XaiopSession({ seats: true });
    assert.throws(
      () => session.join({ paths: [["a"]], logSeq: 0 }),
      (err) => err.code === "JOIN_CUT_INVALID",
    );
  });

  test("slice before session hello is refused", () => {
    const errors = [];
    const session = new XaiopSession({
      seats: true,
      onSeatError(err) {
        errors.push(err.code);
      },
    });
    session.ingest(hello(session, "a", ["p1"]));
    assert.ok(errors.includes("SLICE_NO_SESSION"));
  });

  test("unknown slice op keeps the binding", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "a", ["p1"]));
    session.ingest(encodeSliceFrame({ op: "nope", sessionId: session.sessionId, id: "a" }));
    assert.ok(errors.includes("SLICE_UNKNOWN_OP"));
    assert.equal(session.seat(["p1"]).state, "partial");
  });

  test("child role duplex is rejected", () => {
    const session = new XaiopSession({ seats: true });
    assert.throws(
      () => session.openSlice({ path: ["a"], role: "duplex" }),
      (err) => err.code === "SLICE_ROLE_INVALID",
    );
  });

  test("quantum yields between two ready slices", () => {
    const session = new XaiopSession({ seats: true, mode: "cross", quantumLines: 2 });
    session.ingest(session.helloFrame());
    const a = session.openSlice({ path: ["a"], id: "a", role: "producer", quantumLines: 2 });
    const b = session.openSlice({ path: ["b"], id: "b", role: "producer", quantumLines: 2 });
    a.write("k:1\nk:2\nk:3\n.\n");
    b.write("m:1\nm:2\nm:3\n.\n");
    const wire = session.takeOutbound();
    const yields = wire.split("yield").length - 1;
    assert.ok(yields >= 1);
    assert.match(wire, /"id":"a"/);
    assert.match(wire, /"id":"b"/);
  });

  test("yield inside one chunk does not drop the phase", () => {
    const session = new XaiopSession({ seats: true, mode: "cross", quantumLines: 2 });
    session.ingest(session.helloFrame());
    const a = session.openSlice({ path: ["a"], id: "a", role: "producer", quantumLines: 2 });
    const b = session.openSlice({ path: ["b"], id: "b", role: "producer", quantumLines: 2 });
    a.write(">\nk:1\nk:2\nk:3\n.\n");
    b.write(">\nm:1\nm:2\nm:3\n.\n");
    const wire = session.takeOutbound();
    assert.match(wire, /"op":"open"/);
    const receiver = new XaiopSession({ seats: true, sessionId: "sess" });
    receiver.ingest(receiver.helloFrame());
    for (const id of ["a", "b"]) {
      receiver.ingest(encodeSliceFrame({
        op: "hello", sessionId: "sess", id, path: [id], parent: null,
        role: "producer", epoch: 0, endpointToken: `tok-${id}`,
      }));
    }
    receiver.ingest(wire);
    assert.equal(receiver.seat(["a"]).logSeq, 1);
    assert.equal(receiver.seat(["a"]).value().k, 3);
    assert.equal(receiver.seat(["b"]).logSeq, 1);
  });

  test("join waits when a named seat is absent", () => {
    const session = new XaiopSession({ seats: true });
    const job = session.join({ paths: [["missing"]], logSeq: 1 });
    assert.equal(job.status, "pending");
  });

  test("seats off does not emit slice frames", () => {
    const session = new XaiopSession();
    session.spine.write("k:1\n.\n");
    const wire = session.takeOutbound();
    assert.equal(wire.includes("#!"), false);
    assert.match(wire, /k:1/);
  });

  test("a single ready slice does not yield", () => {
    const session = new XaiopSession({ seats: true, mode: "cross", quantumLines: 1 });
    session.ingest(session.helloFrame());
    const a = session.openSlice({ path: ["a"], id: "a", role: "producer" });
    a.write("k:1\nk:2\n.\n");
    const wire = session.takeOutbound();
    assert.equal(wire.includes("yield"), false);
  });

  test("hash projection is a seat and not a json key", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n#p1\nk:aa\n.\n");
    assert.equal(session.value().p1, undefined);
    assert.ok(session.spine.value());
  });

  test("limit hook return value does not change seat state", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    let seen = 0;
    session.spine.treeLimit(1);
    session.spine.onLimit(() => {
      seen++;
      return false;
    });
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\nk:abcd\n.\n");
    assert.ok(seen >= 1);
    assert.equal(session.spine.state, "steady");
  });

  test("aborting one seat leaves its sibling value", () => {
    const { session } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(hello(session, "b", ["b"]));
    session.ingest(seq(session, "b", 1));
    session.ingest(">\nm:2\n.\n");
    session.ingest(
      encodeSliceFrame({ op: "abort", sessionId: session.sessionId, id: "a", code: "stop" }),
    );
    assert.equal(session.seat(["a"]).state, "absent");
    assert.equal(session.seat(["b"]).logSeq, 1);
    assert.deepEqual(session.seat(["b"]).value(), { m: 2 });
  });

  test("resume fromSeq ahead is refused", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(
      encodeSliceFrame({
        op: "resume",
        sessionId: session.sessionId,
        id: "a",
        fromSeq: 4,
        epoch: 0,
        path: ["a"],
        parent: null,
      }),
    );
    assert.ok(errors.includes("SLICE_RESUME_FUTURE"));
    assert.equal(session.seat(["a"]).state, "partial");
  });

  test("decide drops a line before demux", () => {
    let lines = 0;
    const session = new XaiopSession({
      seats: true,
      sessionId: "sess",
      onDecide(ctx) {
        if (ctx.when !== "line") return undefined;
        lines += 1;
        if (ctx.raw === "skip:1") return null;
        return undefined;
      },
    });
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\nk:ab\nskip:1\n.\n");
    assert.equal(session.spine.logSeq, 1);
    assert.deepEqual(session.spine.value(), { k: "ab" });
    assert.ok(lines >= 4);
  });

  test("spine at into an attached seat is dropped", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>a\n<\nkeep:1\n.\n");
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nm:2\n.\n");
    session.ingest(seq(session, "spine", 2));
    session.ingest(">\n@a\nz:9\nkeep:2\n.\n");
    assert.ok(errors.includes("SEAT_SPINE_INTRUSION"));
    assert.deepEqual(session.seat(["a"]).value(), { m: 2 });
    assert.equal(session.spine.value().keep, 2);
    assert.equal(session.spine.value().z, 9);
  });

  test("a binding frame inside a half line aborts only that seat", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(hello(session, "b", ["b"]));
    session.ingest(seq(session, "b", 1));
    session.ingest(">\nm:2\n.\n");
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1");
    session.ingest(
      encodeSliceFrame({ op: "yield", sessionId: session.sessionId, id: "a" }),
    );
    assert.ok(errors.includes("SLICE_FRAME_SPLIT"));
    assert.equal(session.seat(["a"]).state, "absent");
    assert.equal(session.seat(["b"]).logSeq, 1);
    assert.deepEqual(session.seat(["b"]).value(), { m: 2 });
  });

  test("getResumeState without an identity is the spine", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\nk:1\n.\n");
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nm:2\n.\n");
    assert.equal(session.getResumeState().logSeq, 1);
    assert.deepEqual(session.getResumeState().path, []);
    assert.equal(session.getResumeState({ path: ["a"] }).logSeq, 1);
    assert.deepEqual(session.getResumeState({ path: ["a"] }).path, ["a"]);
  });

  test("an early slice stays orphan until the spine names it", () => {
    const { session } = consumer();
    session.ingest(hello(session, "a", ["p1"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    assert.equal(session.seat(["p1"]).state, "partial");
    assert.equal(session.seat(["p1"]).reason, "orphan");
    assert.deepEqual(session.seat(["p1"]).value(), { k: 1 });
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>p1\n<\n.\n");
    assert.equal(session.seat(["p1"]).state, "steady");
    assert.equal(session.value().p1.k, 1);
  });

  test("a projection leaves when the next phase omits its name", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n#p1\nk:aa\n.\n");
    assert.equal(session.seat(["p1"]).reason, "projected");
    session.ingest(seq(session, "spine", 2));
    session.ingest(">\nz:1\n.\n");
    assert.equal(session.seat(["p1"]).state, "absent");
    assert.equal(session.seat(["p1"]).reason, "left");
  });

  test("a cross socket down keeps state and a latched join", () => {
    const { session } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.openSlice({ path: ["b"], id: "b", mode: "split", role: "producer" });
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>a\n<\n.\n");
    const job = session.join({ paths: [["a"]], logSeq: 1 });
    assert.equal(job.status, "satisfied");
    session.transportDown();
    assert.equal(session.seat(["a"]).transport, "down");
    assert.equal(session.seat(["a"]).state, "steady");
    assert.equal(job.status, "satisfied");
    assert.equal(session.seat(["b"]).transport, "up");
    session.transportUp();
    assert.equal(session.seat(["a"]).transport, "up");
  });

  test("replacing an attached graft is reported and restored", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>a\n<\n.\n");
    const tree = session.value();
    tree.a = { replaced: true };
    session.ingest(seq(session, "spine", 2));
    session.ingest(">\nkeep:2\n.\n");
    assert.ok(errors.includes("SEAT_SPAN_COVERS_GRAFT"));
    assert.equal(session.value().a.k, 1);
    assert.equal(session.seat(["a"]).state, "steady");
  });

  test("a parent cycle is rejected", () => {
    const session = new XaiopSession({ seats: true });
    session.openSlice({ path: ["a"], parent: ["b"], role: "producer" });
    assert.throws(
      () => session.openSlice({ path: ["b"], parent: ["a"], role: "producer" }),
      (err) => err.code === "SLICE_PARENT_CYCLE",
    );
  });

  test("shell keys remain visible beside the child", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>a\nshell:1\n<\n.\n");
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:2\n.\n");
    assert.equal(session.value().a.shell, 1);
    assert.equal(session.value().a.k, 2);
    assert.deepEqual(session.seat(["a"]).value(), { k: 2 });
  });

  test("epoch continues after leave and resets after abort", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    session.ingest(hello(session, "a", ["a"], { epoch: 2 }));
    assert.ok(errors.includes("SLICE_HELLO_CONFLICT"));
    assert.equal(session.seat(["a"]).trace().epoch, 0);
    session.seat(["a"]).leave();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "a", 2));
    session.ingest(">\nk:2\n.\n");
    assert.equal(session.seat(["a"]).logSeq, 2);
    session.seat(["a"]).abort("stop");
    session.ingest(hello(session, "a", ["a"], { epoch: 3 }));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:3\n.\n");
    assert.equal(session.seat(["a"]).logSeq, 1);
    assert.equal(session.seat(["a"]).trace().epoch, 3);
  });

  test("a deleted path becomes path-lost and a wrong root stays partial", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>a\n<\n.\n");
    assert.equal(session.seat(["a"]).state, "steady");
    session.ingest(seq(session, "spine", 2));
    session.ingest(">\n&a\n.\n");
    assert.equal(session.seat(["a"]).reason, "path-lost");
    assert.equal(session.seat(["a"]).state, "partial");
    assert.deepEqual(session.seat(["a"]).value(), { k: 1 });

    session.ingest(hello(session, "b", ["b"], { root: "array" }));
    session.ingest(seq(session, "b", 1));
    session.ingest("-\n:1\n.\n");
    session.ingest(seq(session, "spine", 3));
    session.ingest(">\n>b\n<\n.\n");
    assert.ok(errors.includes("SEAT_ROOT_MISMATCH"));
    assert.equal(session.seat(["b"]).reason, "root-mismatch");
    assert.equal(session.seat(["b"]).state, "partial");
  });

  test("an empty placeholder keeps its identity when the child writes", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>a\n<\n.\n");
    const held = session.value().a;
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    assert.equal(session.value().a, held);
    assert.deepEqual(held, { k: 1 });
    session.ingest(seq(session, "spine", 2));
    session.ingest(">\n&a\n.\n");
    session.ingest(seq(session, "spine", 3));
    session.ingest(">\n>a\n<\n.\n");
    assert.equal(session.seat(["a"]).state, "steady");
    assert.equal(session.seat(["a"]).logSeq, 1);
    assert.deepEqual(session.seat(["a"]).value(), { k: 1 });
  });

  test("an array seat attaches on an empty array placeholder", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(hello(session, "b", ["b"], { root: "array" }));
    session.ingest(seq(session, "b", 1));
    session.ingest("-\n:1\n.\n");
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>b-\n<\n.\n");
    assert.equal(session.seat(["b"]).state, "steady");
    assert.deepEqual(session.value().b, [1]);
  });

  test("broadcast writes outside a seat and skips a seat-only hit", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\n>box\nk:1\n<\n.\n");
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>keep\n>box\nk:1\n<\n<\n>a\n<\n.\n");
    session.ingest(seq(session, "spine", 2));
    session.ingest("!box\nk:9\n.\n");
    assert.equal(session.value().keep.box.k, 9);
    assert.equal(session.value().a.box.k, 1);
    session.ingest(seq(session, "spine", 3));
    session.ingest(">\n&keep\n.\n");
    session.ingest(seq(session, "spine", 4));
    session.ingest("!box\nk:8\n.\n");
    assert.equal(session.value().a.box.k, 1);
    assert.equal(session.value().keep, undefined);
    assert.equal(errors.includes("SEAT_SPINE_INTRUSION"), false);
  });

  test("an empty projection name and a duplicate name do not add seats", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n#\nk:1\n#p\n#p\n.\n");
    assert.ok(errors.includes("PROJECTION_NAME_EMPTY"));
    assert.ok(errors.includes("PROJECTION_NAME_DUP"));
    assert.equal(session.seat(["p"]).reason, "projected");
    assert.equal(session.seat(["p2"]), undefined);
    assert.deepEqual(session.spine.value(), { k: 1 });
  });

  test("an empty phase is null and an open phase does not satisfy join", () => {
    const { session } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(".\n");
    assert.equal(session.seat(["a"]).logSeq, 1);
    assert.equal(session.seat(["a"]).value(), null);
    const nulled = session.join({ paths: [["a"]], logSeq: 1 });
    assert.equal(nulled.status, "satisfied");
    assert.equal(nulled.result()[0].value, null);

    session.ingest(hello(session, "b", ["b"]));
    session.ingest(seq(session, "b", 1));
    session.ingest(">\nk:1\n");
    const job = session.join({ paths: [["b"]], logSeq: 1 });
    assert.equal(session.seat(["b"]).logSeq, 0);
    assert.equal(job.status, "pending");
    session.ingest(".\n");
    assert.equal(job.status, "satisfied");
    assert.equal(job.result()[0].value.k, 1);
  });

  test("a finish tail allocates one logSeq", () => {
    const { session } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n");
    assert.equal(session.seat(["a"]).logSeq, 0);
    session.finish();
    assert.equal(session.seat(["a"]).logSeq, 1);
    assert.equal(session.seat(["a"]).value().k, 1);
  });

  test("quantum 0 still yields at maxHoldLines", () => {
    const session = new XaiopSession({ seats: true, mode: "cross", quantumLines: 0, maxHoldLines: 2 });
    session.ingest(session.helloFrame());
    const a = session.openSlice({ path: ["a"], id: "a", role: "producer", quantumLines: 0 });
    const b = session.openSlice({ path: ["b"], id: "b", role: "producer", quantumLines: 0 });
    a.write("k:1\nk:2\nk:3\n.\n");
    b.write("m:1\nm:2\nm:3\n.\n");
    const wire = session.takeOutbound();
    assert.ok(wire.split("yield").length - 1 >= 1);
  });

  test("a snapshot seeds only when its seq matches the resume cursor", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(encodeSliceFrame({
      op: "resume", sessionId: session.sessionId, id: "a", fromSeq: 0, epoch: 0, path: ["a"], parent: null,
    }));
    session.ingest(encodeSliceFrame({
      op: "snapshot", sessionId: session.sessionId, id: "a", seq: 2, tree: { k: 9 },
    }));
    assert.ok(errors.includes("SLICE_RESUME_MISMATCH"));
    assert.equal(session.seat(["a"]).logSeq, 0);
    assert.equal(session.seat(["a"]).value(), null);
    session.ingest(encodeSliceFrame({
      op: "snapshot", sessionId: session.sessionId, id: "a", seq: 0, tree: { k: 1 },
    }));
    assert.deepEqual(session.seat(["a"]).value(), { k: 1 });
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:2\n.\n");
    session.ingest(encodeSliceFrame({
      op: "resume", sessionId: session.sessionId, id: "a", fromSeq: 1, epoch: 0, path: ["a"], parent: null,
    }));
    session.ingest(encodeSliceFrame({
      op: "snapshot", sessionId: session.sessionId, id: "a", seq: 1, tree: { k: 8 },
    }));
    assert.equal(session.seat(["a"]).value().k, 2);
    assert.equal(session.seat(["a"]).logSeq, 1);
  });

  test("a child hello before its parent stays parent-absent", () => {
    const { session } = consumer();
    session.ingest(hello(session, "child", ["a", "b"], { parent: ["a"] }));
    assert.equal(session.seat(["a", "b"], ["a"]).reason, "parent-absent");
    assert.equal(session.seat(["a", "b"], ["a"]).state, "partial");
    session.ingest(hello(session, "a", ["a"]));
    assert.equal(session.seat(["a", "b"], ["a"]).reason, "hello");
    assert.equal(session.seat(["a"]).reason, "hello");
  });

  test("an inner hash is a nested projection seat", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n#outer\nk:1\n>box\n#inner\nm:2\n<\n.\n");
    assert.equal(session.seat(["outer"]).reason, "projected");
    assert.equal(session.seat(["outer", "inner"], ["outer"]).reason, "projected");
    assert.equal(session.value().outer, undefined);
    assert.equal(session.value().inner, undefined);
    assert.equal(session.spine.value().box.m, 2);
  });

  test("slice frames wait until the peer advertises slice", () => {
    const held = new XaiopSession({ seats: true });
    const seat = held.openSlice({ path: ["a"], id: "a", role: "producer" });
    seat.write("k:1\n.\n");
    assert.equal(held.takeOutbound(), "");
    held.ingest(held.helloFrame());
    assert.match(held.takeOutbound(), /k:1/);

    const peer = new XaiopSession();
    const local = new XaiopSession({ seats: true });
    local.ingest(peer.helloFrame());
    assert.throws(
      () => local.openSlice({ path: ["a"], id: "a", role: "producer" }),
      (err) => err.code === "SLICE_PEER_CAPABILITY",
    );
    assert.equal(local.takeOutbound(), "");
  });

  test("a CR at the end of a write stays with the following LF", () => {
    const session = new XaiopSession({ seats: true, mode: "cross", quantumLines: 1 });
    session.ingest(session.helloFrame());
    const a = session.openSlice({ path: ["a"], id: "a", role: "producer", quantumLines: 1 });
    const b = session.openSlice({ path: ["b"], id: "b", role: "producer", quantumLines: 1 });
    a.write("k:1\r");
    b.write("m:1\n.\n");
    const first = session.takeOutbound();
    assert.equal(first.includes("k:1"), false);
    assert.match(first, /m:1/);
    a.write("\n.\n");
    const second = session.takeOutbound();
    assert.match(second, /k:1\n\.\n/);
    a.write("k:a\\nb\n.\n");
    const escaped = session.takeOutbound();
    assert.match(escaped, /k:a\\nb\n/);
  });

  test("ack, a dropped dot, compact, and a child delete stay on that seat", () => {
    const { session, errors } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(encodeSeqFrame(1));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\nkeep:1\n>a\n<\n.\n");
    assert.ok(errors.includes("SLICE_SEQ_DOUBLE"));
    assert.equal(session.spine.logSeq, 1);
    session.ingest(encodeSliceFrame({ op: "ack", sessionId: session.sessionId, id: "spine", seq: 9 }));
    assert.ok(errors.includes("SLICE_ACK_AHEAD"));
    assert.equal(session.spine.logSeq, 1);
    session.spine.compact({ dropHistory: true });
    assert.equal(session.spine.logSeq, 1);
    assert.equal(session.spine.value().keep, 1);
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nm:1\nn:2\n.\n");
    session.ingest(seq(session, "a", 2));
    session.ingest("&m\n.\n");
    assert.equal(session.seat(["a"]).value().m, undefined);
    assert.equal(session.seat(["a"]).value().n, 2);
    assert.equal(session.spine.value().keep, 1);
    assert.equal(session.seat(["a"]).logSeq, 2);

    const dropped = new XaiopSession({
      seats: true,
      sessionId: "sess",
      onDecide(ctx) {
        if (ctx.when === "line" && ctx.raw === ".") return null;
        return undefined;
      },
    });
    dropped.ingest(dropped.helloFrame());
    dropped.ingest(hello(dropped, "spine", [], { role: "duplex" }));
    dropped.ingest(seq(dropped, "spine", 1));
    dropped.ingest(">\nk:1\n.\n");
    assert.equal(dropped.spine.logSeq, 0);
  });

  test("a spine watch omits an unwatched seat and a seat watch is relative", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(hello(session, "a", ["a"]));
    session.spine.watch(["keep"]);
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\nkeep:1\n>a\n<\n.\n");
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nm:2\nn:3\n.\n");
    assert.equal(session.value().keep, 1);
    assert.equal(session.value().a, undefined);
    assert.equal(session.seat(["a"]).value().m, 2);
    assert.equal(session.seat(["a"]).value().n, 3);
    session.seat(["a"]).watch(["m"]);
    assert.equal(session.seat(["a"]).value().m, 2);
    assert.equal(session.seat(["a"]).value().n, undefined);
  });

  test("socket budget and a seat budget do not fire each other", () => {
    const session = new XaiopSession({ seats: true, sessionId: "sess" });
    let socketHits = 0;
    let seatHits = 0;
    session.socketBudget(12);
    session.onSocketBudget(() => socketHits++);
    session.spine.budget(100000);
    session.spine.onBudget(() => seatHits++);
    session.ingest(session.helloFrame());
    assert.equal(socketHits, 1);
    assert.equal(seatHits, 0);

    const other = new XaiopSession({ seats: true, sessionId: "sess" });
    let socketHits2 = 0;
    let seatHits2 = 0;
    other.socketBudget(1000000);
    other.onSocketBudget(() => socketHits2++);
    other.ingest(other.helloFrame());
    other.ingest(hello(other, "spine", [], { role: "duplex" }));
    other.spine.budget(4);
    other.spine.onBudget(() => seatHits2++);
    other.ingest(seq(other, "spine", 1));
    other.ingest(">\nk:1\n.\n");
    assert.ok(seatHits2 >= 1);
    assert.equal(socketHits2, 0);
  });

  test("leave fails a pending join and leaves a satisfied result", () => {
    const { session } = consumer();
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(hello(session, "b", ["b"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    const done = session.join({ paths: [["a"]], logSeq: 1 });
    assert.equal(done.status, "satisfied");
    const latched = done.result();
    const waiting = session.join({ paths: [["b"]], logSeq: 1 });
    assert.equal(waiting.status, "pending");
    session.seat(["b"]).leave();
    assert.equal(waiting.status, "failed");
    assert.equal(waiting.code, "JOIN_SEAT_LEFT");
    assert.equal(done.status, "satisfied");
    assert.equal(done.result(), latched);
    assert.equal(done.result()[0].value.k, 1);
  });

  test("close fails a join that is still pending", () => {
    const session = new XaiopSession({ seats: true });
    const job = session.join({ paths: [["missing"]], logSeq: 1 });
    assert.equal(job.status, "pending");
    session.close();
    assert.equal(job.status, "failed");
    assert.equal(job.code, "JOIN_SESSION_CLOSED");
  });

  test("a yield frame does not increase logSeq and continuation uses open", () => {
    const session = new XaiopSession({ seats: true, mode: "cross", quantumLines: 1 });
    session.ingest(session.helloFrame());
    const a = session.openSlice({ path: ["a"], id: "a", role: "producer", quantumLines: 1 });
    const b = session.openSlice({ path: ["b"], id: "b", role: "producer", quantumLines: 1 });
    a.write(">\nk:1\nk:2\n.\n");
    b.write(">\nm:1\n.\n");
    const wire = session.takeOutbound();
    assert.match(wire, /"op":"yield"/);
    const ops = [];
    for (const frame of wire.split("#!xaiop/slice/v1\n").slice(1)) {
      const line = frame.split("\n")[0];
      ops.push(JSON.parse(line));
    }
    const aOps = ops.filter((body) => body.id === "a").map((body) => body.op);
    assert.deepEqual(aOps.filter((op) => op === "seq"), ["seq"]);
    assert.ok(aOps.includes("yield"));
    assert.ok(aOps.indexOf("open") > aOps.indexOf("yield"));
    assert.equal(a.logSeq, 1);
    const receiver = new XaiopSession({ seats: true, sessionId: "sess" });
    receiver.ingest(receiver.helloFrame());
    receiver.ingest(hello(receiver, "a", ["a"]));
    receiver.ingest(hello(receiver, "b", ["b"]));
    receiver.ingest(wire);
    assert.equal(receiver.seat(["a"]).logSeq, 1);
    assert.equal(receiver.seat(["a"]).value().k, 2);
    assert.equal(receiver.seat(["b"]).logSeq, 1);
  });

  test("a kept span escapes captured keys and projection pointers share the live tree", () => {
    const calls = [];
    const session = new XaiopSession({
      seats: true,
      sessionId: "sess",
      annotationSpan(ann, _view) {
        calls.push(ann);
        return undefined;
      },
    });
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\npre:1\n#outer\n>box\n#inner\n>m\nz:1\n<\n<\n.\n");
    assert.deepEqual(calls, ["outer"]);
    assert.equal(session.spine.value().pre, 1);
    assert.equal(session.value().outer, undefined);
    const outer = session.seat(["outer"]);
    const inner = session.seat(["outer", "inner"], ["outer"]);
    assert.equal(outer.reason, "projected");
    assert.equal(inner.reason, "projected");
    assert.equal(outer.value().box, session.spine.value().box);
    assert.equal(inner.value().m, outer.value().box.m);
    assert.equal(inner.value().m.z, 1);
    const escaped = session.spine.escapePaths();
    assert.ok(escaped.includes("box"));
    assert.equal(escaped.includes("pre"), false);
    assert.equal(session.spine.state, "steady");
  });

  test("no user span does not escape a projection region", () => {
    const { session } = consumer();
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\npre:1\n#p\nk:1\n.\n");
    assert.equal(session.seat(["p"]).reason, "projected");
    assert.deepEqual(session.spine.escapePaths(), []);
    assert.equal(session.spine.value().k, 1);
    assert.equal(session.spine.value().p, undefined);
  });

  test("span handlers run in order and the first decisive return wins", () => {
    const seen = [];
    const session = new XaiopSession({
      seats: true,
      sessionId: "sess",
      annotationSpan: [
        () => {
          seen.push("a");
          return undefined;
        },
        () => {
          seen.push("b");
          return { hit: 2 };
        },
        () => {
          seen.push("c");
          return { hit: 3 };
        },
      ],
    });
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n#x\nhit:0\n.\n");
    assert.deepEqual(seen, ["a", "b"]);
    assert.equal(session.spine.value().hit, 2);
    assert.ok(session.spine.escapePaths().includes("hit"));
  });

  test("a null span drops the region and a later omit leaves the projection", () => {
    let drop = false;
    const { session, errors } = {
      errors: [],
      session: new XaiopSession({
        seats: true,
        sessionId: "sess",
        onSeatError(err) {
          errors.push(err.code);
        },
        annotationSpan() {
          return drop ? null : undefined;
        },
      }),
    };
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n#p\nk:1\nm:2\n.\n");
    assert.equal(session.seat(["p"]).reason, "projected");
    assert.equal(session.spine.value().k, 1);
    drop = true;
    session.ingest(seq(session, "spine", 2));
    session.ingest(">\n#p\nk:1\nm:2\n.\n");
    assert.equal(session.seat(["p"]).state, "absent");
    assert.equal(session.seat(["p"]).reason, "left");
    assert.equal(session.spine.value().k, undefined);
    assert.equal(session.spine.value().m, undefined);
    assert.equal(session.spine.state, "steady");
    assert.deepEqual(session.spine.escapePaths(), []);
    assert.equal(errors.includes("SEAT_SPAN_COVERS_GRAFT"), false);
  });

  test("a null span keeps an attached graft and drops the other captured keys", () => {
    const errors = [];
    const session = new XaiopSession({
      seats: true,
      sessionId: "sess",
      annotationSpan() {
        return null;
      },
      onSeatError(err) {
        errors.push(err.code);
      },
    });
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>a\n<\n.\n");
    assert.equal(session.seat(["a"]).state, "steady");
    session.ingest(seq(session, "spine", 2));
    session.ingest(">\n#note\ngone:1\n>a\nzz:9\n<\n.\n");
    assert.ok(errors.includes("SEAT_SPAN_COVERS_GRAFT"));
    assert.equal(session.seat(["a"]).state, "steady");
    assert.deepEqual(session.seat(["a"]).value(), { k: 1 });
    assert.equal(session.value().a.k, 1);
    assert.equal(session.value().gone, undefined);
    assert.equal(session.spine.state, "steady");
  });

  test("a remount span ignores graft keys and plants the child back", () => {
    const errors = [];
    const session = new XaiopSession({
      seats: true,
      sessionId: "sess",
      annotationSpan() {
        return { a: { replaced: true }, keep: 3 };
      },
      onSeatError(err) {
        errors.push(err.code);
      },
    });
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "a", ["a"]));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    session.ingest(hello(session, "spine", [], { role: "duplex" }));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>a\n<\n.\n");
    session.ingest(seq(session, "spine", 2));
    session.ingest(">\n#note\n>a\nzz:9\n<\ngone:1\n.\n");
    assert.ok(errors.includes("SEAT_SPAN_COVERS_GRAFT"));
    assert.equal(session.seat(["a"]).state, "steady");
    assert.equal(session.seat(["a"]).value().k, 1);
    assert.equal(session.seat(["a"]).value().replaced, undefined);
    assert.equal(session.value().a.k, 1);
    assert.equal(session.value().keep, 3);
    assert.ok(session.spine.escapePaths().includes("a"));
    assert.ok(session.spine.escapePaths().includes("keep"));
    const note = session.seat(["note"]);
    assert.equal(note.reason, "projected");
    assert.equal(note.value().a, session.value().a);
    assert.equal(note.value().keep, 3);
  });

  test("a yielded phase stays out of the log and is resent from its first line", () => {
    const session = new XaiopSession({ seats: true, mode: "cross", quantumLines: 1 });
    const log = new ResumeWireLog();
    session.setResumeLog(log);
    session.ingest(session.helloFrame());
    const a = session.openSlice({ path: ["a"], id: "a", role: "producer", quantumLines: 1 });
    const b = session.openSlice({ path: ["b"], id: "b", role: "producer", quantumLines: 1 });
    a.write("k:1\nk:2\n");
    b.write("m:1\n.\n");
    const sent = session.takeOutbound();
    assert.match(sent, /yield/);
    assert.equal(a.logSeq, 0);
    assert.equal(log.highestSeq, 0);
    const child = { sessionId: "sess", path: ["a"], parent: [], id: "a" };
    assert.equal(log.wiresAfter(0, child), "");
    const replay = session.resumeWire(0, { path: ["a"] });
    assert.match(replay, /#!xaiop\/slice\/v1/);
    assert.match(replay, /k:1\nk:2\n/);
    assert.equal(replay.includes("yield"), false);
    assert.equal(a.logSeq, 0);
    a.write(".\n");
    session.takeOutbound();
    assert.equal(a.logSeq, 1);
    const stored = log.wiresAfter(0, child);
    assert.match(stored, /k:1\nk:2\n\.\n/);
    assert.equal(stored.includes("#!xaiop/seq/v1"), false);
    a.abort("stop");
    assert.equal(session.resumeWire(0, { path: ["a"] }), log.wiresAfter(0, child));
  });
});
