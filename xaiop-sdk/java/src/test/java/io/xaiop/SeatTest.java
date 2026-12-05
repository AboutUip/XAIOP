package io.xaiop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.xaiop.control.ControlFrames;
import io.xaiop.control.ResumeWireLog;
import io.xaiop.stream.AnnotationSpan;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

class SeatTest {
  private static final class Harness {
    final XaiopSession session;
    final List<String> errors = new ArrayList<>();

    Harness() {
      XaiopSession.Options opts = new XaiopSession.Options();
      opts.seats = true;
      opts.sessionId = "sess";
      opts.onSeatError = err -> errors.add(err.code());
      session = new XaiopSession(opts);
      session.ingest(session.helloFrame());
    }
  }

  private static String hello(XaiopSession session, String id, List<String> path, Map<String, Object> extra) {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("op", "hello");
    body.put("sessionId", session.sessionId());
    body.put("id", id);
    body.put("path", path);
    body.put("parent", null);
    body.put("role", "producer");
    body.put("epoch", 0);
    body.put("endpointToken", "tok-" + id);
    if (extra != null) body.putAll(extra);
    return ControlFrames.encodeSliceFrame(body);
  }

  private static String seq(XaiopSession session, String id, int n) {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("op", "seq");
    body.put("sessionId", session.sessionId());
    body.put("id", id);
    body.put("seq", n);
    return ControlFrames.encodeSliceFrame(body);
  }

  @Test
  void classicModeDoesNotAdvertiseSlice() {
    XaiopSession session = new XaiopSession();
    assertFalse(session.capabilities().contains("xaiop/slice/v1"));
  }

  @Test
  void spinePhaseClosesSteady() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\nk:ab\n.\n");
    assertEquals("steady", h.session.spine().state());
    assertEquals(1, h.session.spine().logSeq());
    assertEquals(Map.of("k", "ab"), h.session.spine().value());
  }

  @Test
  void seqGapDoesNotApplyThePhase() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 3));
    h.session.ingest(">\nk:ab\n.\n");
    assertTrue(h.errors.contains("SLICE_SEQ_GAP"));
    assertEquals(0, h.session.spine().logSeq());
  }

  @Test
  void duplicateHelloIsIdempotentAndConflictIsRefused() {
    Harness h = new Harness();
    String frame = hello(h.session, "a", List.of("p1"), null);
    h.session.ingest(frame);
    h.session.ingest(frame);
    h.session.ingest(hello(h.session, "a", List.of("p2"), null));
    assertTrue(h.errors.contains("SLICE_HELLO_CONFLICT"));
    assertEquals(List.of("p1"), h.session.seat(List.of("p1")).path());
    assertNull(h.session.seat(List.of("p2")));
  }

  @Test
  void prefixPathIsRejected() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(hello(h.session, "b", List.of("a", "b"), null));
    assertTrue(h.errors.contains("SEAT_PATH_CONFLICT"));
  }

  @Test
  void joinWaitsThenLatches() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(hello(h.session, "a", List.of("p1"), null));
    h.session.ingest(hello(h.session, "b", List.of("p2"), null));
    XaiopSession.Join job = h.session.join(Map.of("paths", List.of(List.of("p1"), List.of("p2")), "logSeq", 1));
    assertEquals("pending", job.status());
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:1\n.\n");
    assertEquals("pending", job.status());
    h.session.ingest(seq(h.session, "b", 1));
    h.session.ingest(">\nm:2\n.\n");
    assertEquals("satisfied", job.status());
    List<Map<String, Object>> result = job.result();
    assertEquals(2, result.size());
    h.session.ingest(seq(h.session, "a", 2));
    h.session.ingest(">\nk:9\n.\n");
    assertEquals("satisfied", job.status());
    @SuppressWarnings("unchecked")
    Map<String, Object> first = (Map<String, Object>) result.get(0).get("value");
    assertEquals(1, first.get("k"));
  }

  @Test
  void joinCutZeroIsRejected() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    XaiopSession session = new XaiopSession(opts);
    XaiopSession.SeatError err =
        assertThrows(
            XaiopSession.SeatError.class,
            () -> session.join(Map.of("paths", List.of(List.of("a")), "logSeq", 0)));
    assertEquals("JOIN_CUT_INVALID", err.code());
  }

  @Test
  void sliceBeforeSessionHelloIsRefused() {
    List<String> errors = new ArrayList<>();
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.onSeatError = err -> errors.add(err.code());
    XaiopSession session = new XaiopSession(opts);
    session.ingest(hello(session, "a", List.of("p1"), null));
    assertTrue(errors.contains("SLICE_NO_SESSION"));
  }

  @Test
  void unknownSliceOpKeepsTheBinding() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("p1"), null));
    h.session.ingest(ControlFrames.encodeSliceFrame(Map.of("op", "nope", "sessionId", h.session.sessionId(), "id", "a")));
    assertTrue(h.errors.contains("SLICE_UNKNOWN_OP"));
    assertEquals("partial", h.session.seat(List.of("p1")).state());
  }

  @Test
  void childRoleDuplexIsRejected() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    XaiopSession session = new XaiopSession(opts);
    XaiopSession.SeatError err =
        assertThrows(
            XaiopSession.SeatError.class,
            () -> session.openSlice(Map.of("path", List.of("a"), "role", "duplex")));
    assertEquals("SLICE_ROLE_INVALID", err.code());
  }

  @Test
  void quantumYieldsBetweenTwoReadySlices() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.mode = "cross";
    opts.quantumLines = 2;
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    XaiopSession.Seat a =
        session.openSlice(Map.of("path", List.of("a"), "id", "a", "role", "producer", "quantumLines", 2));
    XaiopSession.Seat b =
        session.openSlice(Map.of("path", List.of("b"), "id", "b", "role", "producer", "quantumLines", 2));
    a.write("k:1\nk:2\nk:3\n.\n");
    b.write("m:1\nm:2\nm:3\n.\n");
    String wire = session.takeOutbound();
    assertTrue(wire.split("yield", -1).length - 1 >= 1);
    assertTrue(wire.contains("\"id\":\"a\""));
    assertTrue(wire.contains("\"id\":\"b\""));
  }

  @Test
  void singleReadySliceDoesNotYield() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.mode = "cross";
    opts.quantumLines = 1;
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    XaiopSession.Seat a = session.openSlice(Map.of("path", List.of("a"), "id", "a", "role", "producer"));
    a.write("k:1\nk:2\n.\n");
    assertFalse(session.takeOutbound().contains("yield"));
  }

  @Test
  void hashProjectionIsNotAJsonKey() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n#p1\nk:aa\n.\n");
    @SuppressWarnings("unchecked")
    Map<String, Object> value = (Map<String, Object>) h.session.value();
    assertFalse(value.containsKey("p1"));
    assertTrue(h.session.spine().value() != null);
  }

  @Test
  void limitHookReturnDoesNotChangeSeatState() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    AtomicInteger seen = new AtomicInteger();
    h.session.spine().treeLimit(1);
    h.session.spine().onLimit(notice -> seen.incrementAndGet());
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\nk:abcd\n.\n");
    assertTrue(seen.get() >= 1);
    assertEquals("steady", h.session.spine().state());
  }

  @Test
  void abortingOneSeatLeavesItsSibling() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(hello(h.session, "b", List.of("b"), null));
    h.session.ingest(seq(h.session, "b", 1));
    h.session.ingest(">\nm:2\n.\n");
    h.session.ingest(
        ControlFrames.encodeSliceFrame(
            Map.of("op", "abort", "sessionId", h.session.sessionId(), "id", "a", "code", "stop")));
    assertEquals("absent", h.session.seat(List.of("a")).state());
    assertEquals(1, h.session.seat(List.of("b")).logSeq());
    assertEquals(Map.of("m", 2), h.session.seat(List.of("b")).value());
  }

  @Test
  void resumeFromSeqAheadIsRefused() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("op", "resume");
    body.put("sessionId", h.session.sessionId());
    body.put("id", "a");
    body.put("fromSeq", 4);
    body.put("epoch", 0);
    body.put("path", List.of("a"));
    body.put("parent", null);
    h.session.ingest(ControlFrames.encodeSliceFrame(body));
    assertTrue(h.errors.contains("SLICE_RESUME_FUTURE"));
    assertEquals("partial", h.session.seat(List.of("a")).state());
  }

  @Test
  void yieldInsideOneChunkDoesNotDropThePhase() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.mode = "cross";
    opts.quantumLines = 2;
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    XaiopSession.Seat a =
        session.openSlice(Map.of("path", List.of("a"), "id", "a", "role", "producer", "quantumLines", 2));
    XaiopSession.Seat b =
        session.openSlice(Map.of("path", List.of("b"), "id", "b", "role", "producer", "quantumLines", 2));
    a.write(">\nk:1\nk:2\nk:3\n.\n");
    b.write(">\nm:1\nm:2\nm:3\n.\n");
    String wire = session.takeOutbound();
    assertTrue(wire.contains("\"op\":\"open\""));
    Harness receiver = new Harness();
    receiver.session.ingest(hello(receiver.session, "a", List.of("a"), null));
    receiver.session.ingest(hello(receiver.session, "b", List.of("b"), null));
    receiver.session.ingest(wire);
    assertEquals(1, receiver.session.seat(List.of("a")).logSeq());
    assertEquals(Map.of("k", 3), receiver.session.seat(List.of("a")).value());
    assertEquals(1, receiver.session.seat(List.of("b")).logSeq());
  }

  @Test
  void seatsOffDoesNotEmitSliceFrames() {
    XaiopSession session = new XaiopSession();
    session.spine().write("k:1\n.\n");
    String wire = session.takeOutbound();
    assertFalse(wire.contains("#!"));
    assertTrue(wire.contains("k:1"));
  }

  @Test
  void decideDropsALineBeforeDemux() {
    List<String> lines = new ArrayList<>();
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.sessionId = "sess";
    opts.onDecide =
        ctx -> {
          if (!"line".equals(ctx.get("when"))) return null;
          lines.add(String.valueOf(ctx.get("raw")));
          if ("skip:1".equals(ctx.get("raw"))) return XaiopByteParser.Decide.DROP;
          return null;
        };
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "spine", List.of(), Map.of("role", "duplex")));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\nk:ab\nskip:1\n.\n");
    assertEquals(1, session.spine().logSeq());
    assertEquals(Map.of("k", "ab"), session.spine().value());
    assertTrue(lines.size() >= 4);
  }

  @Test
  void spineAtIntoAnAttachedSeatIsDropped() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n>a\n<\nkeep:1\n.\n");
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nm:2\n.\n");
    h.session.ingest(seq(h.session, "spine", 2));
    h.session.ingest(">\n@a\nz:9\nkeep:2\n.\n");
    assertTrue(h.errors.contains("SEAT_SPINE_INTRUSION"));
    assertEquals(Map.of("m", 2), h.session.seat(List.of("a")).value());
    @SuppressWarnings("unchecked")
    Map<String, Object> spine = (Map<String, Object>) h.session.spine().value();
    assertEquals(2, spine.get("keep"));
    assertEquals(9, spine.get("z"));
  }

  @Test
  void bindingFrameInsideAHalfLineAbortsOnlyThatSeat() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(hello(h.session, "b", List.of("b"), null));
    h.session.ingest(seq(h.session, "b", 1));
    h.session.ingest(">\nm:2\n.\n");
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:1");
    h.session.ingest(
        ControlFrames.encodeSliceFrame(
            Map.of("op", "yield", "sessionId", h.session.sessionId(), "id", "a")));
    assertTrue(h.errors.contains("SLICE_FRAME_SPLIT"));
    assertEquals("absent", h.session.seat(List.of("a")).state());
    assertEquals(1, h.session.seat(List.of("b")).logSeq());
    assertEquals(Map.of("m", 2), h.session.seat(List.of("b")).value());
  }

  @Test
  void resumeStateWithoutIdentityIsTheSpine() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\nk:1\n.\n");
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nm:2\n.\n");
    assertEquals(1, h.session.getResumeState().get("logSeq"));
    assertEquals(List.of(), h.session.getResumeState().get("path"));
    assertEquals(List.of("a"), h.session.getResumeState(List.of("a"), List.of()).get("path"));
    io.xaiop.control.ResumeWireLog log = new io.xaiop.control.ResumeWireLog();
    log.record(1, ">\na:1\n.\n");
    log.record(Map.of("seq", 1, "wire", ">\nk:1\n.\n", "sessionId", "sess", "path", List.of("a"), "id", "a"));
    assertEquals(1, log.highestSeq());
    assertTrue(log.wiresAfter(0).contains("seq/v1"));
    String sliced = log.wiresAfter(0, Map.of("sessionId", "sess", "path", List.of("a"), "id", "a"));
    assertTrue(sliced.contains("slice/v1"));
    assertFalse(sliced.contains("seq/v1"));
  }

  @Test
  void earlySliceStaysOrphanUntilSpineNamesIt() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("p1"), null));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:1\n.\n");
    assertEquals("partial", h.session.seat(List.of("p1")).state());
    assertEquals("orphan", h.session.seat(List.of("p1")).reason());
    assertEquals(Map.of("k", 1), h.session.seat(List.of("p1")).value());
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n>p1\n<\n.\n");
    assertEquals("steady", h.session.seat(List.of("p1")).state());
    @SuppressWarnings("unchecked")
    Map<String, Object> planted = (Map<String, Object>) ((Map<?, ?>) h.session.value()).get("p1");
    assertEquals(1, planted.get("k"));
  }

  @Test
  void projectionLeavesWhenTheNextPhaseOmitsIt() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n#p1\nk:aa\n.\n");
    assertEquals("projected", h.session.seat(List.of("p1")).reason());
    h.session.ingest(seq(h.session, "spine", 2));
    h.session.ingest(">\nz:1\n.\n");
    assertEquals("absent", h.session.seat(List.of("p1")).state());
    assertEquals("left", h.session.seat(List.of("p1")).reason());
  }

  @Test
  void crossSocketDownKeepsStateAndALatchedJoin() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.openSlice(Map.of("path", List.of("b"), "id", "b", "mode", "split", "role", "producer"));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:1\n.\n");
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n>a\n<\n.\n");
    XaiopSession.Join job = h.session.join(Map.of("paths", List.of(List.of("a")), "logSeq", 1));
    assertEquals("satisfied", job.status());
    h.session.transportDown();
    assertEquals("down", h.session.seat(List.of("a")).transport());
    assertEquals("steady", h.session.seat(List.of("a")).state());
    assertEquals("satisfied", job.status());
    assertEquals("up", h.session.seat(List.of("b")).transport());
    h.session.transportUp();
    assertEquals("up", h.session.seat(List.of("a")).transport());
  }

  @Test
  void replacingAnAttachedGraftIsReportedAndRestored() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:1\n.\n");
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n>a\n<\n.\n");
    @SuppressWarnings("unchecked")
    Map<String, Object> tree = (Map<String, Object>) h.session.value();
    tree.put("a", Map.of("replaced", true));
    h.session.ingest(seq(h.session, "spine", 2));
    h.session.ingest(">\nkeep:2\n.\n");
    assertTrue(h.errors.contains("SEAT_SPAN_COVERS_GRAFT"));
    @SuppressWarnings("unchecked")
    Map<String, Object> restored = (Map<String, Object>) ((Map<?, ?>) h.session.value()).get("a");
    assertEquals(1, restored.get("k"));
    assertEquals("steady", h.session.seat(List.of("a")).state());
  }

  @Test
  void parentCycleIsRejected() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    XaiopSession session = new XaiopSession(opts);
    session.openSlice(Map.of("path", List.of("a"), "parent", List.of("b"), "role", "producer"));
    XaiopSession.SeatError err =
        assertThrows(
            XaiopSession.SeatError.class,
            () -> session.openSlice(Map.of("path", List.of("b"), "parent", List.of("a"), "role", "producer")));
    assertEquals("SLICE_PARENT_CYCLE", err.code());
  }

  @Test
  void shellKeysRemainVisibleBesideTheChild() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n>a\nshell:1\n<\n.\n");
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:2\n.\n");
    @SuppressWarnings("unchecked")
    Map<String, Object> view = (Map<String, Object>) ((Map<?, ?>) h.session.value()).get("a");
    assertEquals(1, view.get("shell"));
    assertEquals(2, view.get("k"));
    assertEquals(Map.of("k", 2), h.session.seat(List.of("a")).value());
  }

  @Test
  void epochContinuesAfterLeaveAndResetsAfterAbort() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:1\n.\n");
    h.session.ingest(hello(h.session, "a", List.of("a"), Map.of("epoch", 2)));
    assertTrue(h.errors.contains("SLICE_HELLO_CONFLICT"));
    assertEquals(0, h.session.seat(List.of("a")).trace().get("epoch"));
    h.session.seat(List.of("a")).leave();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(seq(h.session, "a", 2));
    h.session.ingest(">\nk:2\n.\n");
    assertEquals(2, h.session.seat(List.of("a")).logSeq());
    h.session.seat(List.of("a")).abort("stop");
    h.session.ingest(hello(h.session, "a", List.of("a"), Map.of("epoch", 3)));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:3\n.\n");
    assertEquals(1, h.session.seat(List.of("a")).logSeq());
    assertEquals(3, h.session.seat(List.of("a")).trace().get("epoch"));
  }

  @Test
  void deletedPathIsLostAndWrongRootStaysPartial() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:1\n.\n");
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n>a\n<\n.\n");
    assertEquals("steady", h.session.seat(List.of("a")).state());
    h.session.ingest(seq(h.session, "spine", 2));
    h.session.ingest(">\n&a\n.\n");
    assertEquals("path-lost", h.session.seat(List.of("a")).reason());
    assertEquals("partial", h.session.seat(List.of("a")).state());
    assertEquals(Map.of("k", 1), h.session.seat(List.of("a")).value());
    h.session.ingest(hello(h.session, "b", List.of("b"), Map.of("root", "array")));
    h.session.ingest(seq(h.session, "b", 1));
    h.session.ingest("-\n:1\n.\n");
    h.session.ingest(seq(h.session, "spine", 3));
    h.session.ingest(">\n>b\n<\n.\n");
    assertTrue(h.errors.contains("SEAT_ROOT_MISMATCH"));
    assertEquals("root-mismatch", h.session.seat(List.of("b")).reason());
    assertEquals("partial", h.session.seat(List.of("b")).state());
  }

  @Test
  @SuppressWarnings("unchecked")
  void emptyPlaceholderKeepsIdentityAndReattaches() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n>a\n<\n.\n");
    Map<String, Object> held = (Map<String, Object>) ((Map<?, ?>) h.session.value()).get("a");
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:1\n.\n");
    assertSame(held, ((Map<?, ?>) h.session.value()).get("a"));
    assertEquals(1, held.get("k"));
    h.session.ingest(seq(h.session, "spine", 2));
    h.session.ingest(">\n&a\n.\n");
    h.session.ingest(seq(h.session, "spine", 3));
    h.session.ingest(">\n>a\n<\n.\n");
    assertEquals("steady", h.session.seat(List.of("a")).state());
    assertEquals(1, h.session.seat(List.of("a")).logSeq());
    assertEquals(1, ((Map<?, ?>) h.session.seat(List.of("a")).value()).get("k"));
  }

  @Test
  void arraySeatAttachesOnEmptyArray() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(hello(h.session, "b", List.of("b"), Map.of("root", "array")));
    h.session.ingest(seq(h.session, "b", 1));
    h.session.ingest("-\n:1\n.\n");
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n>b-\n<\n.\n");
    assertEquals("steady", h.session.seat(List.of("b")).state());
    assertEquals(List.of(1), ((Map<?, ?>) h.session.value()).get("b"));
  }

  @Test
  @SuppressWarnings("unchecked")
  void broadcastWritesOutsideAndSkipsSeatOnly() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\n>box\nk:1\n<\n.\n");
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n>keep\n>box\nk:1\n<\n<\n>a\n<\n.\n");
    h.session.ingest(seq(h.session, "spine", 2));
    h.session.ingest("!box\nk:9\n.\n");
    Map<String, Object> tree = (Map<String, Object>) h.session.value();
    assertEquals(9, ((Map<?, ?>) ((Map<?, ?>) tree.get("keep")).get("box")).get("k"));
    assertEquals(1, ((Map<?, ?>) ((Map<?, ?>) tree.get("a")).get("box")).get("k"));
    h.session.ingest(seq(h.session, "spine", 3));
    h.session.ingest(">\n&keep\n.\n");
    h.session.ingest(seq(h.session, "spine", 4));
    h.session.ingest("!box\nk:8\n.\n");
    tree = (Map<String, Object>) h.session.value();
    assertEquals(1, ((Map<?, ?>) ((Map<?, ?>) tree.get("a")).get("box")).get("k"));
    assertFalse(tree.containsKey("keep"));
    assertFalse(h.errors.contains("SEAT_SPINE_INTRUSION"));
  }

  @Test
  void emptyAndDuplicateProjectionNames() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n#\nk:1\n#p\n#p\n.\n");
    assertTrue(h.errors.contains("PROJECTION_NAME_EMPTY"));
    assertTrue(h.errors.contains("PROJECTION_NAME_DUP"));
    assertEquals("projected", h.session.seat(List.of("p")).reason());
    assertNull(h.session.seat(List.of("p2")));
    assertEquals(Map.of("k", 1), h.session.spine().value());
  }

  @Test
  @SuppressWarnings("unchecked")
  void emptyPhaseIsNullAndOpenPhaseDoesNotJoin() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(".\n");
    assertEquals(1, h.session.seat(List.of("a")).logSeq());
    assertNull(h.session.seat(List.of("a")).value());
    XaiopSession.Join nulled = h.session.join(Map.of("paths", List.of(List.of("a")), "logSeq", 1));
    assertEquals("satisfied", nulled.status());
    assertNull(nulled.result().get(0).get("value"));
    h.session.ingest(hello(h.session, "b", List.of("b"), null));
    h.session.ingest(seq(h.session, "b", 1));
    h.session.ingest(">\nk:1\n");
    XaiopSession.Join job = h.session.join(Map.of("paths", List.of(List.of("b")), "logSeq", 1));
    assertEquals(0, h.session.seat(List.of("b")).logSeq());
    assertEquals("pending", job.status());
    h.session.ingest(".\n");
    assertEquals("satisfied", job.status());
    assertEquals(1, ((Map<?, ?>) job.result().get(0).get("value")).get("k"));
  }

  @Test
  void finishTailAllocatesLogSeq() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:1\n");
    assertEquals(0, h.session.seat(List.of("a")).logSeq());
    h.session.finish();
    assertEquals(1, h.session.seat(List.of("a")).logSeq());
    assertEquals(1, ((Map<?, ?>) h.session.seat(List.of("a")).value()).get("k"));
  }

  @Test
  void quantumZeroYieldsAtMaxHold() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.mode = "cross";
    opts.quantumLines = 0;
    opts.maxHoldLines = 2;
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    XaiopSession.Seat a = session.openSlice(Map.of("path", List.of("a"), "id", "a", "role", "producer", "quantumLines", 0));
    XaiopSession.Seat b = session.openSlice(Map.of("path", List.of("b"), "id", "b", "role", "producer", "quantumLines", 0));
    a.write("k:1\nk:2\nk:3\n.\n");
    b.write("m:1\nm:2\nm:3\n.\n");
    assertTrue(session.takeOutbound().contains("yield"));
  }

  @Test
  @SuppressWarnings("unchecked")
  void snapshotSeedsOnlyWhenSeqMatchesResume() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    Map<String, Object> resume = new LinkedHashMap<>();
    resume.put("op", "resume");
    resume.put("sessionId", h.session.sessionId());
    resume.put("id", "a");
    resume.put("fromSeq", 0);
    resume.put("epoch", 0);
    resume.put("path", List.of("a"));
    resume.put("parent", null);
    h.session.ingest(ControlFrames.encodeSliceFrame(resume));
    Map<String, Object> bad = new LinkedHashMap<>();
    bad.put("op", "snapshot");
    bad.put("sessionId", h.session.sessionId());
    bad.put("id", "a");
    bad.put("seq", 2);
    bad.put("tree", Map.of("k", 9));
    h.session.ingest(ControlFrames.encodeSliceFrame(bad));
    assertTrue(h.errors.contains("SLICE_RESUME_MISMATCH"));
    assertEquals(0, h.session.seat(List.of("a")).logSeq());
    assertNull(h.session.seat(List.of("a")).value());
    Map<String, Object> good = new LinkedHashMap<>();
    good.put("op", "snapshot");
    good.put("sessionId", h.session.sessionId());
    good.put("id", "a");
    good.put("seq", 0);
    good.put("tree", Map.of("k", 1));
    h.session.ingest(ControlFrames.encodeSliceFrame(good));
    assertEquals(1, ((Map<?, ?>) h.session.seat(List.of("a")).value()).get("k"));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:2\n.\n");
    resume.put("fromSeq", 1);
    h.session.ingest(ControlFrames.encodeSliceFrame(resume));
    Map<String, Object> later = new LinkedHashMap<>();
    later.put("op", "snapshot");
    later.put("sessionId", h.session.sessionId());
    later.put("id", "a");
    later.put("seq", 1);
    later.put("tree", Map.of("k", 8));
    h.session.ingest(ControlFrames.encodeSliceFrame(later));
    assertEquals(2, ((Map<?, ?>) h.session.seat(List.of("a")).value()).get("k"));
    assertEquals(1, h.session.seat(List.of("a")).logSeq());
  }

  @Test
  void childHelloBeforeParentStaysParentAbsent() {
    Harness h = new Harness();
    Map<String, Object> parent = new LinkedHashMap<>();
    parent.put("parent", List.of("a"));
    h.session.ingest(hello(h.session, "child", List.of("a", "b"), parent));
    assertEquals("parent-absent", h.session.seat(List.of("a", "b"), List.of("a")).reason());
    assertEquals("partial", h.session.seat(List.of("a", "b"), List.of("a")).state());
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    assertEquals("hello", h.session.seat(List.of("a", "b"), List.of("a")).reason());
    assertEquals("hello", h.session.seat(List.of("a")).reason());
  }

  @Test
  @SuppressWarnings("unchecked")
  void innerHashIsANestedProjection() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\n#outer\nk:1\n>box\n#inner\nm:2\n<\n.\n");
    assertEquals("projected", h.session.seat(List.of("outer")).reason());
    assertEquals("projected", h.session.seat(List.of("outer", "inner"), List.of("outer")).reason());
    Map<String, Object> tree = (Map<String, Object>) h.session.value();
    assertFalse(tree.containsKey("outer"));
    assertFalse(tree.containsKey("inner"));
    assertEquals(2, ((Map<?, ?>) ((Map<?, ?>) h.session.spine().value()).get("box")).get("m"));
  }

  @Test
  @SuppressWarnings("unchecked")
  void ackDroppedDotCompactAndChildDelete() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(ControlFrames.encodeSeqFrame(1));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\nkeep:1\n>a\n<\n.\n");
    assertTrue(h.errors.contains("SLICE_SEQ_DOUBLE"));
    assertEquals(1, h.session.spine().logSeq());
    Map<String, Object> ack = new LinkedHashMap<>();
    ack.put("op", "ack");
    ack.put("sessionId", h.session.sessionId());
    ack.put("id", "spine");
    ack.put("seq", 9);
    h.session.ingest(ControlFrames.encodeSliceFrame(ack));
    assertTrue(h.errors.contains("SLICE_ACK_AHEAD"));
    assertEquals(1, h.session.spine().logSeq());
    h.session.spine().compact(true);
    assertEquals(1, h.session.spine().logSeq());
    assertEquals(1, ((Map<?, ?>) h.session.spine().value()).get("keep"));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nm:1\nn:2\n.\n");
    h.session.ingest(seq(h.session, "a", 2));
    h.session.ingest("&m\n.\n");
    Map<String, Object> child = (Map<String, Object>) h.session.seat(List.of("a")).value();
    assertFalse(child.containsKey("m"));
    assertEquals(2, child.get("n"));
    assertEquals(1, ((Map<?, ?>) h.session.spine().value()).get("keep"));
    assertEquals(2, h.session.seat(List.of("a")).logSeq());

    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.sessionId = "sess";
    opts.onDecide = ctx -> "line".equals(ctx.get("when")) && ".".equals(ctx.get("raw")) ? XaiopByteParser.Decide.DROP : null;
    XaiopSession dropped = new XaiopSession(opts);
    dropped.ingest(dropped.helloFrame());
    dropped.ingest(hello(dropped, "spine", List.of(), Map.of("role", "duplex")));
    dropped.ingest(seq(dropped, "spine", 1));
    dropped.ingest(">\nk:1\n.\n");
    assertEquals(0, dropped.spine().logSeq());
  }

  @Test
  void sliceFramesWaitForPeerCapability() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    XaiopSession held = new XaiopSession(opts);
    XaiopSession.Seat seat = held.openSlice(Map.of("path", List.of("a"), "id", "a", "role", "producer"));
    seat.write("k:1\n.\n");
    assertEquals("", held.takeOutbound());
    held.ingest(held.helloFrame());
    assertTrue(held.takeOutbound().contains("k:1"));
    XaiopSession local = new XaiopSession(opts);
    local.ingest(new XaiopSession().helloFrame());
    XaiopSession.SeatError err =
        assertThrows(
            XaiopSession.SeatError.class,
            () -> local.openSlice(Map.of("path", List.of("a"), "id", "a", "role", "producer")));
    assertEquals("SLICE_PEER_CAPABILITY", err.code());
    assertEquals("", local.takeOutbound());
  }

  @Test
  void trailingCrStaysWithTheFollowingLf() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.mode = "cross";
    opts.quantumLines = 1;
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    XaiopSession.Seat a = session.openSlice(Map.of("path", List.of("a"), "id", "a", "role", "producer", "quantumLines", 1));
    XaiopSession.Seat b = session.openSlice(Map.of("path", List.of("b"), "id", "b", "role", "producer", "quantumLines", 1));
    a.write("k:1\r");
    b.write("m:1\n.\n");
    String first = session.takeOutbound();
    assertFalse(first.contains("k:1"));
    assertTrue(first.contains("m:1"));
    a.write("\n.\n");
    String second = session.takeOutbound();
    assertTrue(second.contains("k:1\n.\n"));
    a.write("k:a\\nb\n.\n");
    assertTrue(session.takeOutbound().contains("k:a\\nb\n"));
  }

  @Test
  @SuppressWarnings("unchecked")
  void spineWatchOmitsUnwatchedSeat() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.spine().watch(List.of("keep"));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\nkeep:1\n>a\n<\n.\n");
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nm:2\nn:3\n.\n");
    Map<String, Object> tree = (Map<String, Object>) h.session.value();
    assertEquals(1, tree.get("keep"));
    assertFalse(tree.containsKey("a"));
    assertEquals(2, ((Map<?, ?>) h.session.seat(List.of("a")).value()).get("m"));
    assertEquals(3, ((Map<?, ?>) h.session.seat(List.of("a")).value()).get("n"));
    h.session.seat(List.of("a")).watch(List.of("m"));
    Map<String, Object> filtered = (Map<String, Object>) h.session.seat(List.of("a")).value();
    assertEquals(2, filtered.get("m"));
    assertFalse(filtered.containsKey("n"));
  }

  @Test
  void socketBudgetAndSeatBudgetDoNotFireEachOther() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.sessionId = "sess";
    XaiopSession session = new XaiopSession(opts);
    int[] socketHits = {0};
    int[] seatHits = {0};
    session.socketBudget(12);
    session.onSocketBudget(stats -> socketHits[0]++);
    session.spine().budget(100000);
    session.spine().onBudget(stats -> seatHits[0]++);
    session.ingest(session.helloFrame());
    assertEquals(1, socketHits[0]);
    assertEquals(0, seatHits[0]);

    XaiopSession other = new XaiopSession(opts);
    int[] socketHits2 = {0};
    int[] seatHits2 = {0};
    other.socketBudget(1000000);
    other.onSocketBudget(stats -> socketHits2[0]++);
    other.ingest(other.helloFrame());
    other.ingest(hello(other, "spine", List.of(), Map.of("role", "duplex")));
    other.spine().budget(4);
    other.spine().onBudget(stats -> seatHits2[0]++);
    other.ingest(seq(other, "spine", 1));
    other.ingest(">\nk:1\n.\n");
    assertTrue(seatHits2[0] >= 1);
    assertEquals(0, socketHits2[0]);
  }

  @Test
  @SuppressWarnings("unchecked")
  void leaveFailsPendingJoinAndKeepsSatisfiedResult() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "a", List.of("a"), null));
    h.session.ingest(hello(h.session, "b", List.of("b"), null));
    h.session.ingest(seq(h.session, "a", 1));
    h.session.ingest(">\nk:1\n.\n");
    XaiopSession.Join done = h.session.join(Map.of("paths", List.of(List.of("a")), "logSeq", 1));
    assertEquals("satisfied", done.status());
    List<Map<String, Object>> latched = done.result();
    XaiopSession.Join waiting = h.session.join(Map.of("paths", List.of(List.of("b")), "logSeq", 1));
    assertEquals("pending", waiting.status());
    h.session.seat(List.of("b")).leave();
    assertEquals("failed", waiting.status());
    assertEquals("JOIN_SEAT_LEFT", waiting.code());
    assertEquals("satisfied", done.status());
    assertSame(latched, done.result());
    assertEquals(1, ((Map<?, ?>) latched.get(0).get("value")).get("k"));
  }

  @Test
  void closeFailsAJoinThatIsStillPending() {
    XaiopSession session = new XaiopSession(new XaiopSession.Options());
    session.ingest(session.helloFrame());
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    XaiopSession seated = new XaiopSession(opts);
    XaiopSession.Join job = seated.join(Map.of("paths", List.of(List.of("missing")), "logSeq", 1));
    assertEquals("pending", job.status());
    seated.close();
    assertEquals("failed", job.status());
    assertEquals("JOIN_SESSION_CLOSED", job.code());
  }

  @Test
  @SuppressWarnings("unchecked")
  void yieldFrameDoesNotIncreaseLogSeq() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.mode = "cross";
    opts.quantumLines = 1;
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    XaiopSession.Seat a = session.openSlice(Map.of("path", List.of("a"), "id", "a", "role", "producer", "quantumLines", 1));
    XaiopSession.Seat b = session.openSlice(Map.of("path", List.of("b"), "id", "b", "role", "producer", "quantumLines", 1));
    a.write(">\nk:1\nk:2\n.\n");
    b.write(">\nm:1\n.\n");
    String wire = session.takeOutbound();
    assertTrue(wire.contains("\"op\":\"yield\"") || wire.contains("\"op\": \"yield\""));
    List<String> aOps = new ArrayList<>();
    for (String frame : wire.split("#!xaiop/slice/v1\n")) {
      if (frame.isEmpty()) continue;
      Object parsed = Json.parse(frame.split("\n", 2)[0]);
      if (!(parsed instanceof Map<?, ?> body) || !"a".equals(body.get("id"))) continue;
      aOps.add(String.valueOf(body.get("op")));
    }
    assertEquals(List.of("seq"), aOps.stream().filter("seq"::equals).toList());
    assertTrue(aOps.contains("yield"));
    assertTrue(aOps.indexOf("open") > aOps.indexOf("yield"));
    assertEquals(1, a.logSeq());
    XaiopSession.Options recvOpts = new XaiopSession.Options();
    recvOpts.seats = true;
    recvOpts.sessionId = "sess";
    XaiopSession receiver = new XaiopSession(recvOpts);
    receiver.ingest(receiver.helloFrame());
    receiver.ingest(hello(receiver, "a", List.of("a"), null));
    receiver.ingest(hello(receiver, "b", List.of("b"), null));
    receiver.ingest(wire);
    assertEquals(1, receiver.seat(List.of("a")).logSeq());
    assertEquals(2, ((Map<?, ?>) receiver.seat(List.of("a")).value()).get("k"));
    assertEquals(1, receiver.seat(List.of("b")).logSeq());
  }

  @Test
  @SuppressWarnings("unchecked")
  void keptSpanEscapesCapturedKeysAndSharesLivePointers() {
    List<String> calls = new ArrayList<>();
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.sessionId = "sess";
    opts.annotationSpan = List.of((ann, view) -> {
      calls.add(ann);
      return AnnotationSpan.KEEP;
    });
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "spine", List.of(), Map.of("role", "duplex")));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\npre:1\n#outer\n>box\n#inner\n>m\nz:1\n<\n<\n.\n");
    assertEquals(List.of("outer"), calls);
    Map<String, Object> spine = (Map<String, Object>) session.spine().value();
    assertEquals(1, spine.get("pre"));
    assertFalse(((Map<?, ?>) session.value()).containsKey("outer"));
    XaiopSession.Seat outer = session.seat(List.of("outer"));
    XaiopSession.Seat inner = session.seat(List.of("outer", "inner"), List.of("outer"));
    assertEquals("projected", outer.reason());
    assertEquals("projected", inner.reason());
    assertSame(((Map<?, ?>) outer.value()).get("box"), spine.get("box"));
    assertSame(((Map<?, ?>) inner.value()).get("m"), ((Map<?, ?>) ((Map<?, ?>) outer.value()).get("box")).get("m"));
    assertEquals(1, ((Map<?, ?>) ((Map<?, ?>) inner.value()).get("m")).get("z"));
    assertTrue(session.spine().escapePaths().contains("box"));
    assertFalse(session.spine().escapePaths().contains("pre"));
    assertEquals("steady", session.spine().state());
  }

  @Test
  @SuppressWarnings("unchecked")
  void noUserSpanDoesNotEscapeAProjectionRegion() {
    Harness h = new Harness();
    h.session.ingest(hello(h.session, "spine", List.of(), Map.of("role", "duplex")));
    h.session.ingest(seq(h.session, "spine", 1));
    h.session.ingest(">\npre:1\n#p\nk:1\n.\n");
    assertEquals("projected", h.session.seat(List.of("p")).reason());
    assertTrue(h.session.spine().escapePaths().isEmpty());
    assertEquals(1, ((Map<?, ?>) h.session.spine().value()).get("k"));
    assertFalse(((Map<?, ?>) h.session.spine().value()).containsKey("p"));
  }

  @Test
  @SuppressWarnings("unchecked")
  void spanHandlersRunInOrder() {
    List<String> seen = new ArrayList<>();
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.sessionId = "sess";
    opts.annotationSpan = List.of(
        (ann, view) -> { seen.add("a"); return AnnotationSpan.KEEP; },
        (ann, view) -> { seen.add("b"); return Map.of("hit", 2); },
        (ann, view) -> { seen.add("c"); return Map.of("hit", 3); });
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "spine", List.of(), Map.of("role", "duplex")));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n#x\nhit:0\n.\n");
    assertEquals(List.of("a", "b"), seen);
    assertEquals(2, ((Map<?, ?>) session.spine().value()).get("hit"));
    assertTrue(session.spine().escapePaths().contains("hit"));
  }

  @Test
  @SuppressWarnings("unchecked")
  void nullSpanDropsTheRegion() {
    boolean[] drop = {false};
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.sessionId = "sess";
    opts.onSeatError = err -> {};
    opts.annotationSpan = List.of((ann, view) -> drop[0] ? null : AnnotationSpan.KEEP);
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "spine", List.of(), Map.of("role", "duplex")));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n#p\nk:1\nm:2\n.\n");
    assertEquals("projected", session.seat(List.of("p")).reason());
    assertEquals(1, ((Map<?, ?>) session.spine().value()).get("k"));
    drop[0] = true;
    session.ingest(seq(session, "spine", 2));
    session.ingest(">\n#p\nk:1\nm:2\n.\n");
    assertEquals("absent", session.seat(List.of("p")).state());
    assertEquals("left", session.seat(List.of("p")).reason());
    assertFalse(((Map<?, ?>) session.spine().value()).containsKey("k"));
    assertFalse(((Map<?, ?>) session.spine().value()).containsKey("m"));
    assertEquals("steady", session.spine().state());
    assertTrue(session.spine().escapePaths().isEmpty());
  }

  @Test
  @SuppressWarnings("unchecked")
  void nullSpanKeepsAnAttachedGraft() {
    List<String> errors = new ArrayList<>();
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.sessionId = "sess";
    opts.onSeatError = err -> errors.add(err.code());
    opts.annotationSpan = List.of((ann, view) -> null);
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "a", List.of("a"), null));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    session.ingest(hello(session, "spine", List.of(), Map.of("role", "duplex")));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>a\n<\n.\n");
    assertEquals("steady", session.seat(List.of("a")).state());
    session.ingest(seq(session, "spine", 2));
    session.ingest(">\n#note\ngone:1\n>a\nzz:9\n<\n.\n");
    assertTrue(errors.contains("SEAT_SPAN_COVERS_GRAFT"));
    assertEquals("steady", session.seat(List.of("a")).state());
    assertEquals(1, ((Map<?, ?>) session.seat(List.of("a")).value()).get("k"));
    assertEquals(1, ((Map<?, ?>) ((Map<?, ?>) session.value()).get("a")).get("k"));
    assertFalse(((Map<?, ?>) session.value()).containsKey("gone"));
    assertEquals("steady", session.spine().state());
  }

  @Test
  @SuppressWarnings("unchecked")
  void remountSpanIgnoresGraftKeys() {
    List<String> errors = new ArrayList<>();
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.sessionId = "sess";
    opts.onSeatError = err -> errors.add(err.code());
    opts.annotationSpan = List.of((ann, view) -> {
      Map<String, Object> child = new LinkedHashMap<>();
      child.put("replaced", true);
      Map<String, Object> out = new LinkedHashMap<>();
      out.put("a", child);
      out.put("keep", 3);
      return out;
    });
    XaiopSession session = new XaiopSession(opts);
    session.ingest(session.helloFrame());
    session.ingest(hello(session, "a", List.of("a"), null));
    session.ingest(seq(session, "a", 1));
    session.ingest(">\nk:1\n.\n");
    session.ingest(hello(session, "spine", List.of(), Map.of("role", "duplex")));
    session.ingest(seq(session, "spine", 1));
    session.ingest(">\n>a\n<\n.\n");
    session.ingest(seq(session, "spine", 2));
    session.ingest(">\n#note\n>a\nzz:9\n<\ngone:1\n.\n");
    assertTrue(errors.contains("SEAT_SPAN_COVERS_GRAFT"));
    assertEquals("steady", session.seat(List.of("a")).state());
    assertEquals(1, ((Map<?, ?>) session.seat(List.of("a")).value()).get("k"));
    assertFalse(((Map<?, ?>) session.seat(List.of("a")).value()).containsKey("replaced"));
    assertEquals(1, ((Map<?, ?>) ((Map<?, ?>) session.value()).get("a")).get("k"));
    assertEquals(3, ((Map<?, ?>) session.value()).get("keep"));
    assertTrue(session.spine().escapePaths().contains("a"));
    assertTrue(session.spine().escapePaths().contains("keep"));
    XaiopSession.Seat note = session.seat(List.of("note"));
    assertEquals("projected", note.reason());
    assertSame(((Map<?, ?>) note.value()).get("a"), ((Map<?, ?>) session.value()).get("a"));
    assertEquals(3, ((Map<?, ?>) note.value()).get("keep"));
  }

  @Test
  void yieldedPhaseIsResentWholeAndStaysOutOfTheLog() {
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = true;
    opts.mode = "cross";
    opts.quantumLines = 1;
    opts.sessionId = "sess";
    XaiopSession session = new XaiopSession(opts);
    ResumeWireLog log = new ResumeWireLog();
    session.setResumeLog(log);
    session.ingest(session.helloFrame());
    XaiopSession.Seat a =
        session.openSlice(Map.of("path", List.of("a"), "id", "a", "role", "producer", "quantumLines", 1));
    XaiopSession.Seat b =
        session.openSlice(Map.of("path", List.of("b"), "id", "b", "role", "producer", "quantumLines", 1));
    a.write("k:1\nk:2\n");
    b.write("m:1\n.\n");
    String sent = session.takeOutbound();
    assertTrue(sent.contains("yield"));
    assertEquals(0, a.logSeq());
    assertEquals(0, log.highestSeq());
    Map<String, Object> child = new LinkedHashMap<>();
    child.put("sessionId", "sess");
    child.put("path", List.of("a"));
    child.put("parent", List.of());
    child.put("id", "a");
    assertEquals("", log.wiresAfter(0, child));
    String replay = session.resumeWire(0, List.of("a"), List.of());
    assertTrue(replay.contains("#!xaiop/slice/v1"));
    assertTrue(replay.contains("k:1\nk:2\n"));
    assertFalse(replay.contains("yield"));
    a.write(".\n");
    session.takeOutbound();
    assertEquals(1, a.logSeq());
    String stored = log.wiresAfter(0, child);
    assertTrue(stored.contains("k:1\nk:2\n.\n"));
    assertFalse(stored.contains("#!xaiop/seq/v1"));
  }
}
