package io.xaiop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNotNull;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.xaiop.control.ControlDemux;
import io.xaiop.control.ControlDispatch;
import io.xaiop.control.ControlFrames;
import io.xaiop.control.ControlIngest;
import io.xaiop.control.ControlPlaneHost;
import io.xaiop.control.ControlSessionState;
import io.xaiop.control.ResumeWireLog;
import io.xaiop.control.XaiopControlError;
import io.xaiop.control.XaiopResumeLogError;
import io.xaiop.stream.XaiopStream;
import io.xaiop.ws.WsSocket;
import io.xaiop.ws.XaiopWsConnection;
import java.util.function.Consumer;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Resume log + ControlPlaneHost unit tests (Node {@code control.resume.test.js}) — no WS. */
class ControlResumeTest {

  @Test
  void resumeWireLogRecordWiresAfterMonotonic() {
    ResumeWireLog log = new ResumeWireLog();
    log.record(1, ">\na:1\n.\n", Map.of("a", 1));
    log.record(2, ">\nb:2\n.\n");
    log.record(3, ">\nc:3\n.\n", Map.of("a", 1, "b", 2, "c", 3));
    assertEquals(3, log.size());
    assertEquals(3, log.highestSeq());
    assertEquals(">\na:1\n.\n>\nb:2\n.\n>\nc:3\n.\n", log.wiresAfterRaw(0));
    assertEquals(">\nb:2\n.\n>\nc:3\n.\n", log.wiresAfterRaw(1));
    assertEquals("", log.wiresAfterRaw(3));
    assertTrue(log.wiresAfter(1).startsWith("#!xaiop/seq/v1\n{\"seq\":2}\n"));
    assertTrue(log.wiresAfter(1).contains("#!xaiop/seq/v1\n{\"seq\":3}\n"));
    assertEquals(Map.of("a", 1), log.committedAt(1));
    assertNull(log.entryAt(9));
    assertThrows(XaiopResumeLogError.class, () -> log.record(2, "x"));
    log.clear();
    assertEquals(0, log.size());
  }

  @Test
  void childLaneReplayIsSliceStamped() {
    ResumeWireLog log = new ResumeWireLog();
    log.record(1, ">\na:1\n.\n");
    Map<String, Object> child = new LinkedHashMap<>();
    child.put("seq", 1);
    child.put("wire", ">\nk:1\n.\n");
    child.put("sessionId", "sess");
    child.put("parent", List.of());
    child.put("path", List.of("a"));
    child.put("id", "a");
    log.record(child);
    assertEquals(1, log.highestSeq());
    assertTrue(log.wiresAfter(0).contains("#!xaiop/seq/v1"));
    String sliced =
        log.wiresAfter(
            0, Map.of("sessionId", "sess", "parent", List.of(), "path", List.of("a"), "id", "a"));
    assertTrue(sliced.contains("#!xaiop/slice/v1"));
    assertFalse(sliced.contains("#!xaiop/seq/v1"));
    String spineAgain =
        log.wiresAfter(0, Map.of("sessionId", "sess", "parent", List.of(), "path", List.of()));
    assertTrue(spineAgain.contains("#!xaiop/seq/v1"));
    assertTrue(spineAgain.contains("a:1"));
    assertFalse(spineAgain.contains("k:1"));
  }

  @Test
  void streamResumeStateUsesAttachedSeats() {
    XaiopStream.Options opts = new XaiopStream.Options();
    opts.session = Boolean.TRUE;
    XaiopStream stream = new XaiopStream("raw://seats-off", opts);
    Map<String, Object> plain = stream.getResumeState();
    assertEquals(plain.get("seq"), plain.get("logSeq"));
    assertFalse(plain.containsKey("path"));
    Map<String, Object> ignored = stream.getResumeState(List.of("a"), List.of());
    assertEquals(plain.get("seq"), ignored.get("logSeq"));
    assertEquals(plain.get("sessionId"), ignored.get("sessionId"));
    assertFalse(ignored.containsKey("path"));

    XaiopSession.Options so = new XaiopSession.Options();
    so.seats = true;
    so.sessionId = "seat-s";
    so.epoch = 2;
    XaiopSession session = new XaiopSession(so);
    session.ingest(session.helloFrame());
    session.ingest(sliceHello(session, "spine", List.of(), "duplex"));
    session.ingest(sliceSeq(session, "spine", 1));
    session.ingest(">\nk:1\n.\n");
    session.openSlice(Map.of("path", List.of("a"), "id", "a", "role", "producer"));
    stream.setSeatsSession(session);

    Map<String, Object> spine = stream.getResumeState();
    assertEquals("seat-s", spine.get("sessionId"));
    assertEquals(plain.get("seq"), spine.get("seq"));
    assertEquals(1, ((Number) spine.get("logSeq")).intValue());
    assertEquals(0, ((Number) spine.get("inboundSeq")).intValue());
    assertEquals(2, ((Number) spine.get("epoch")).intValue());
    assertEquals(List.of(), spine.get("path"));
    assertTrue(spine.containsKey("committedSnapshot"));

    Map<String, Object> child = stream.getResumeState(List.of("a"), List.of());
    assertEquals(plain.get("seq"), child.get("seq"));
    assertEquals(0, ((Number) child.get("logSeq")).intValue());
    assertEquals(List.of("a"), child.get("path"));
    assertEquals(0, ((Number) child.get("inboundSeq")).intValue());
    assertNull(stream.getResumeState(List.of("missing"), List.of()));

    XaiopStream off = new XaiopStream("raw://seats-only");
    assertNull(off.getResumeState());
    assertNull(off.getResumeState(List.of("a"), List.of()));
    off.setSeatsSession(session);
    Map<String, Object> only = off.getResumeState();
    assertEquals(1, ((Number) only.get("logSeq")).intValue());
    assertEquals(0, ((Number) only.get("seq")).intValue());
    assertEquals(List.of(), only.get("path"));
  }

  @Test
  void wsResumeStateKeepsOutboundSeqBesideSeatCursor() {
    XaiopWsConnection.Options opts = new XaiopWsConnection.Options();
    opts.session = Boolean.TRUE;
    XaiopWsConnection conn = new XaiopWsConnection(new QuietSocket(), opts);
    Map<String, Object> plain = conn.getResumeState();
    assertEquals(plain.get("seq"), plain.get("logSeq"));
    assertEquals(0, ((Number) plain.get("outboundSeq")).intValue());
    assertFalse(conn.getResumeState(List.of("a"), List.of()).containsKey("path"));
    assertTrue(conn.pushJson("a", 1));

    XaiopSession.Options so = new XaiopSession.Options();
    so.seats = true;
    so.sessionId = "seat-s";
    so.epoch = 1;
    XaiopSession session = new XaiopSession(so);
    conn.setSeatsSession(session);
    Map<String, Object> spine = conn.getResumeState();
    assertEquals(0, ((Number) spine.get("logSeq")).intValue());
    assertEquals(plain.get("seq"), spine.get("seq"));
    assertEquals(1, ((Number) spine.get("outboundSeq")).intValue());
    assertEquals(0, ((Number) spine.get("inboundSeq")).intValue());
    assertEquals(1, ((Number) spine.get("epoch")).intValue());
    assertEquals(List.of(), spine.get("path"));
    assertEquals("seat-s", spine.get("sessionId"));
  }

  private static String sliceHello(XaiopSession session, String id, List<String> path, String role) {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("op", "hello");
    body.put("sessionId", session.sessionId());
    body.put("id", id);
    body.put("path", path);
    body.put("parent", null);
    body.put("role", role);
    body.put("epoch", 2);
    body.put("endpointToken", "tok-" + id);
    return ControlFrames.encodeSliceFrame(body);
  }

  private static String sliceSeq(XaiopSession session, String id, int n) {
    Map<String, Object> body = new LinkedHashMap<>();
    body.put("op", "seq");
    body.put("sessionId", session.sessionId());
    body.put("id", id);
    body.put("seq", n);
    return ControlFrames.encodeSliceFrame(body);
  }

  private static final class QuietSocket implements WsSocket {
    @Override
    public int readyState() {
      return OPEN;
    }

    @Override
    public long bufferedAmount() {
      return 0;
    }

    @Override
    public void send(String text) {}

    @Override
    public void close(int code, String reason) {}

    @Override
    public void terminate() {}

    @Override
    public void onMessage(Consumer<String> handler) {}

    @Override
    public void onClose(Runnable handler) {}

    @Override
    public void onError(Consumer<Throwable> handler) {}

    @Override
    public void removeListeners() {}
  }

  @Test
  void demuxFlushCompletesHeaderOnlyFrame() {
    ControlDemux demux = new ControlDemux();
    assertEquals(0, demux.push("#!xaiop/session/v1").frames().size());
    ControlDemux.PushResult out = demux.flush();
    assertEquals(1, out.frames().size());
    assertEquals("", out.frames().get(0).body());
    assertEquals("", out.wireText());
  }

  @Test
  void demuxFlushCompletesPendingBodyWithoutTrailingLf() {
    ControlDemux demux = new ControlDemux();
    demux.push("#!xaiop/ack/v1\n");
    ControlDemux.PushResult mid = demux.push("{\"sessionId\":\"s\",\"seq\":2}");
    ControlDemux.PushResult out = mid.frames().isEmpty() ? demux.flush() : mid;
    assertEquals(1, out.frames().size());
    @SuppressWarnings("unchecked")
    Map<String, Object> body = (Map<String, Object>) Json.parse(out.frames().get(0).body());
    assertEquals(2, body.get("seq"));
  }

  @Test
  void crlfWirePreservedWhenPeelingControl() {
    ControlDemux demux = new ControlDemux();
    Map<String, Object> session = new LinkedHashMap<>();
    session.put("sessionId", "s");
    session.put("role", "duplex");
    session.put("capabilities", List.of());
    session.put("epoch", 0);
    String text =
        ">\r\na:1\r\n.\r\n"
            + ControlFrames.encodeSessionFrame(session)
            + ">\r\nb:2\r\n.\r\n";
    ControlDemux.PushResult out = demux.push(text);
    assertEquals(1, out.frames().size());
    assertEquals(">\r\na:1\r\n.\r\n>\r\nb:2\r\n.\r\n", out.wireText());
  }

  @Test
  void halfLineWireCarryAcrossPushes() {
    ControlDemux demux = new ControlDemux();
    assertEquals(">\n", demux.push(">\na:").wireText());
    assertEquals("a:1\n.\n", demux.push("1\n.\n").wireText());
  }

  @Test
  void unsupportedCapabilityVersionReports() {
    List<XaiopControlError> errors = new ArrayList<>();
    ControlIngest ingest =
        new ControlIngest(
            new ControlDispatch.Handlers()
                .onControlError(errors::add)
                .onSession(
                    (b, f) -> {
                      throw new IllegalStateException("should not run");
                    }));
    String wire = ingest.push("#!xaiop/session/v99\n{}\n>\na:1\n.\n");
    assertEquals(">\na:1\n.\n", wire);
    assertEquals("CONTROL_UNKNOWN_CAPABILITY", errors.get(0).getCode());
  }

  @Test
  void invalidTypesJsonBodyReports() {
    List<XaiopControlError> errors = new ArrayList<>();
    ControlIngest ingest =
        new ControlIngest(new ControlDispatch.Handlers().onControlError(errors::add));
    ingest.push("#!xaiop/types/v1\n{not-json}\n");
    assertTrue(
        errors.stream()
            .anyMatch(
                e ->
                    "CONTROL_BODY_JSON".equals(e.getCode())
                        || "CONTROL_TYPES_PAYLOAD".equals(e.getCode())));
    errors.clear();
    ingest.push("#!xaiop/types/v1\n{\"version\":1}\n");
    assertTrue(errors.stream().anyMatch(e -> "CONTROL_TYPES_PAYLOAD".equals(e.getCode())));
  }

  @Test
  void controlPlaneHostSendRequiresSession() {
    List<String> sent = new ArrayList<>();
    ControlPlaneHost host =
        ControlPlaneHost.Options.builder()
            .send(
                t -> {
                  sent.add(t);
                  return true;
                })
            .build();
    assertThrows(IllegalArgumentException.class, () -> host.sendAck(1));
    assertThrows(IllegalArgumentException.class, () -> host.sendSnapshot(Map.of()));
    assertThrows(
        IllegalArgumentException.class, () -> host.sendResume(Map.of("fromSeq", 0)));
    assertNull(host.getResumeState());

    host.sendSession(Map.of("role", "producer"));
    assertTrue(sent.get(0).startsWith("#!xaiop/session/v1\n"));
    assertTrue(host.sendAck(0));
    assertTrue(host.sendResume(Map.of("fromSeq", 0)));
    assertTrue(host.sendSnapshot(Map.of("hello", 1)));
    assertNotNull(host.getResumeState().get("sessionId"));
  }

  @Test
  void notePhaseMetaAdvancesSessionAndAutoAck() {
    List<String> sent = new ArrayList<>();
    ControlPlaneHost host =
        ControlPlaneHost.Options.builder()
            .send(
                t -> {
                  sent.add(t);
                  return true;
                })
            .session(true)
            .autoAck(true)
            .build();
    Map<String, Object> meta = new LinkedHashMap<>();
    meta.put("seq", 2);
    meta.put("seqs", List.of(1, 2));
    host.notePhaseMeta(meta);
    assertEquals(2, host.phaseSeq());
    assertTrue(sent.stream().anyMatch(t -> t.contains("#!xaiop/ack/v1")));
    String ackFrame = sent.stream().filter(t -> t.contains("/ack/")).findFirst().orElseThrow();
    Object ackBody = Json.parse(ackFrame.split("\n")[1]);
    assertEquals(2, ((Map<?, ?>) ackBody).get("seq"));
  }

  @Test
  void applyPeerSessionAndNoteAck() {
    ControlSessionState s = ControlSessionState.of("local", "duplex");
    s.applyPeerSession(
        Map.of(
            "sessionId",
            "peer",
            "epoch",
            3,
            "capabilities",
            List.of(ControlFrames.CONTROL_CAPABILITY.ACK_V1)));
    assertEquals("peer", s.getPeerSessionId());
    assertEquals(3, s.getEpoch());
    assertTrue(s.noteAck(5));
    assertFalse(s.noteAck(4));
    assertEquals(5, s.getAckedSeq());
  }

  @Test
  void stampWireWithLogSeq() {
    String stamped = ControlFrames.stampWireWithLogSeq(3, ">\na:1\n.\n");
    assertTrue(stamped.startsWith("#!xaiop/seq/v1\n{\"seq\":3}\n"));
    assertTrue(stamped.endsWith(">\na:1\n.\n"));
  }
}
