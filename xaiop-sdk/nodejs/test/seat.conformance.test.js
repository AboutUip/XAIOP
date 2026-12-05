import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { describe, test } from "node:test";
import { encodeSliceFrame, ResumeWireLog, XaiopSession } from "../dist/index.js";

const cases = JSON.parse(
  readFileSync(new URL("../../conformance/seat/cases.json", import.meta.url), "utf8"),
);

function sessionFor(item) {
  const errors = [];
  const limits = [];
  const session = new XaiopSession({
    seats: item.seats === true,
    sessionId: "sess",
    mode: item.mode,
    quantumLines: item.quantumLines,
    maxHoldLines: item.maxHoldLines,
    epoch: item.epoch,
    symbolKeys: item.symbolKeys === true,
    onDecide: item.decideDrop || item.decideInject
      ? (ctx) => {
          if (!ctx || ctx.when !== "line") return undefined;
          if (item.decideDrop && ctx.raw === item.decideDrop) return null;
          if (item.decideInject && ctx.raw === "INJECT") {
            return '#!xaiop/slice/v1\n{"op":"seq","sessionId":"sess","id":"b","seq":1}\n>\nm:9\n.\n';
          }
          return undefined;
        }
      : undefined,
    annotationSpan:
      item.span === "null"
        ? () => null
        : item.span === "keep"
          ? () => undefined
          : item.span === "remount"
            ? () => ({ a: { replaced: true }, keep: 3 })
            : undefined,
    onSeatError(err) {
      errors.push(err.code);
    },
  });
  const socketHits = [];
  const seatHits = [];
  if (item.socketBudget) {
    session.socketBudget(item.socketBudget);
    session.onSocketBudget(() => socketHits.push(1));
  }
  session.spine.onBudget(() => seatHits.push(1));
  const resumeLog = item.resumeLog ? new ResumeWireLog() : null;
  if (resumeLog) session.setResumeLog(resumeLog);
  if (item.sessionHello) session.ingest(session.helloFrame());
  session.spine.onLimit(() => limits.push(1));
  return { session, errors, limits, socketHits, seatHits, resumeLog };
}

function sliceFrame(session, body) {
  return encodeSliceFrame({ sessionId: session.sessionId, ...body });
}

function applySteps(session, errors, item, jobBox, hits) {
  hits.budgetHits = [];
  for (const step of item.steps || []) {
    if (step.slice) session.ingest(sliceFrame(session, step.slice));
    if (step.text) session.ingest(step.text);
    if (step.finish) session.finish();
    if (step.close) session.close();
    if (step.transport === "down") session.transportDown();
    if (step.transport === "up") session.transportUp();
    if (step.lanes) {
      try {
        session.lanes(step.lanes);
      } catch (err) {
        errors.push(err.code);
      }
    }
    if (step.openSlice) {
      try {
        session.openSlice(step.openSlice);
      } catch (err) {
        errors.push(err.code);
      }
    }
    if (step.take) {
      const wire = session.takeOutbound().replace(/: /g, ":");
      if (step.take.empty) assert.equal(wire, "");
      if (step.take.omits) assert.equal(wire.includes(step.take.omits), false, wire);
      for (const needle of step.take.has || []) assert.ok(wire.includes(needle), wire);
      if (step.take.order) {
        let at = 0;
        for (const part of step.take.order) {
          const found = wire.indexOf(part, at);
          assert.ok(found >= at, wire);
          at = found + part.length;
        }
      }
    }
    if (step.writePhase) {
      const seat = session.seat(step.writePhase.path || [], step.writePhase.parent || []);
      seat.writePhase(step.writePhase.value);
    }
    if (step.write) {
      try {
        session.seat(step.write.path, step.write.parent || []).write(step.write.text);
      } catch (err) {
        errors.push(err.code);
      }
    }
    if (step.treeLimit != null) session.spine.treeLimit(step.treeLimit);
    if (step.watch) {
      const target = step.watch.seat ? session.seat(step.watch.seat) : session.spine;
      target.watch(step.watch.path);
    }
    if (step.budget) {
      const target = step.budget.seat ? session.seat(step.budget.seat) : session.spine;
      target.budget(step.budget.n);
      const key = JSON.stringify(step.budget.seat || []);
      target.onBudget(() => hits.budgetHits.push(key));
    }
    if (step.budgetHits) {
      const key = JSON.stringify(step.budgetHits.seat || []);
      const n = hits.budgetHits.filter((hit) => hit === key).length;
      assert.equal(n, step.budgetHits.n);
    }
    if (step.bufferLength) {
      const target = step.bufferLength.seat ? session.seat(step.bufferLength.seat) : session.spine;
      assert.equal(target.bufferLength(), step.bufferLength.n);
    }
    if (step.phaseCount) {
      const seat = session.seat(step.phaseCount.seat, step.phaseCount.parent || []);
      assert.equal(seat.phaseEvents(), step.phaseCount.n);
    }
    if (step.sameRef) {
      const first = session.value();
      const second = session.value();
      let left = first;
      let right = second;
      for (const seg of step.sameRef) {
        left = left[seg];
        right = right[seg];
      }
      assert.equal(left, right);
    }
    if (step.compact) {
      const target = step.compact.seat ? session.seat(step.compact.seat) : session.spine;
      target.compact({ dropHistory: step.compact.dropHistory !== false });
    }
    if (step.join) jobBox.job = session.join(step.join);
    if (step.error) assert.ok(errors.includes(step.error), `${item.name} missing ${step.error}`);
    if (step.quiet) assert.deepEqual(errors, []);
    if (step.spine) {
      if (step.spine.state) assert.equal(session.spine.state, step.spine.state);
      if (step.spine.reason) assert.equal(session.spine.reason, step.spine.reason);
      if (step.spine.logSeq != null) assert.equal(session.spine.logSeq, step.spine.logSeq);
      if (Object.prototype.hasOwnProperty.call(step.spine, "value")) {
        assert.deepEqual(session.spine.value(), step.spine.value);
      }
    }
    if (step.seat) {
      const seat = session.seat(step.seat.path, step.seat.parent || []);
      assert.ok(seat, item.name);
      if (step.seat.state) assert.equal(seat.state, step.seat.state);
      if (step.seat.reason) assert.equal(seat.reason, step.seat.reason);
      if (step.seat.logSeq != null) assert.equal(seat.logSeq, step.seat.logSeq);
      if (step.seat.epoch != null) assert.equal(seat.trace().epoch, step.seat.epoch);
      if (step.seat.transport) assert.equal(seat.transport, step.seat.transport);
      if (Object.prototype.hasOwnProperty.call(step.seat, "value")) {
        assert.deepEqual(seat.value(), step.seat.value);
      }
    }
    if (step.seatMissing) assert.equal(session.seat(step.seatMissing), undefined);
    if (step.joinStatus) assert.equal(jobBox.job.status, step.joinStatus);
    if (step.joinCode) assert.equal(jobBox.job.code, step.joinCode);
    if (step.sessionValue) assert.deepEqual(session.value(), step.sessionValue);
    if (step.socketHits != null) assert.equal(hits.socketHits.length, step.socketHits);
    if (step.seatHits != null) assert.equal(hits.seatHits.length, step.seatHits);
    if (step.seatHitsMin != null) assert.ok(hits.seatHits.length >= step.seatHitsMin);
    if (step.limitQuiet) assert.equal(hits.limits.length, 0);
    if (step.eventsEmpty) assert.deepEqual(session.spine.events(), []);
    if (step.escapeEmpty) assert.deepEqual(session.spine.escapePaths(), []);
    if (step.escapeHas) assert.ok(session.spine.escapePaths().includes(step.escapeHas));
    if (step.escapeOmits) assert.equal(session.spine.escapePaths().includes(step.escapeOmits), false);
    if (step.resumeAfter && hits.resumeLog) {
      const spec = step.resumeAfter;
      const wire = hits.resumeLog.wiresAfter(spec.fromSeq, {
        sessionId: session.sessionId,
        path: spec.path || [],
        parent: spec.parent || [],
        id: spec.id,
      });
      if (spec.omits) assert.equal(wire.includes(spec.omits), false, wire);
      for (const needle of spec.has || []) assert.ok(wire.includes(needle), wire);
    }
    if (step.joinValue) {
      assert.deepEqual(jobBox.job.result()[step.joinValue.index].value, step.joinValue.value);
    }
    if (step.valueOmits) assert.equal(session.value()[step.valueOmits], undefined);
  }
}

describe("seat conformance", () => {
  for (const item of cases) {
    test(item.name, () => {
      if (item.open) {
        const { session } = sessionFor(item);
        assert.throws(() => session.openSlice(item.open), (err) => err.code === item.error);
        return;
      }
      if (item.join && !item.steps) {
        const { session } = sessionFor(item);
        if (item.error) {
          assert.throws(() => session.join(item.join), (err) => err.code === item.error);
          return;
        }
        const job = session.join(item.join);
        if (item.joinStatus) assert.equal(job.status, item.joinStatus);
        if (item.joinCode) assert.equal(job.code, item.joinCode);
        return;
      }
      if (item.openWrite) {
        const { session } = sessionFor(item);
        session.ingest(session.helloFrame());
        const writes = Array.isArray(item.openWrite) ? item.openWrite : [item.openWrite];
        for (const write of writes) {
          const seat = session.openSlice({
            path: write.path,
            id: write.id,
            role: "producer",
            quantumLines: item.quantumLines,
          });
          seat.write(write.text);
        }
        const wire = session.takeOutbound();
        if (item.outboundOmits) assert.equal(wire.includes(item.outboundOmits), false);
        for (const needle of item.outboundHas || []) assert.ok(wire.includes(needle), wire);
        return;
      }
      const { session, errors, limits, socketHits, seatHits, resumeLog } = sessionFor(item);
      if (item.expectCapabilitiesOmits) {
        assert.equal(session.capabilities().includes(item.expectCapabilitiesOmits), false);
      }
      const jobBox = {};
      applySteps(session, errors, item, jobBox, { socketHits, seatHits, resumeLog, limits });
      if (item.steps?.some((step) => step.limitNotified)) assert.ok(limits.length >= 1);
    });
  }
});
