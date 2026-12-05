package io.xaiop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.xaiop.control.ControlFrames;
import io.xaiop.control.ResumeWireLog;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Same cases.json as Node, Python, and Go. */
class SeatConformanceTest {
  @Test
  void sharedFixture() throws Exception {
    Path path = Path.of("..", "conformance", "seat", "cases.json");
    if (!Files.exists(path)) path = Path.of("xaiop-sdk", "conformance", "seat", "cases.json");
    Object parsed = Json.parse(Files.readString(path));
    @SuppressWarnings("unchecked")
    List<Map<String, Object>> cases = (List<Map<String, Object>>) parsed;
    for (Map<String, Object> item : cases) {
      run(item);
    }
  }

  private static void run(Map<String, Object> item) {
    List<String> errors = new ArrayList<>();
    List<Integer> limits = new ArrayList<>();
    XaiopSession.Options opts = new XaiopSession.Options();
    opts.seats = Boolean.TRUE.equals(item.get("seats"));
    opts.sessionId = "sess";
    if (item.get("mode") instanceof String mode) opts.mode = mode;
    if (item.get("quantumLines") != null) opts.quantumLines = asInt(item.get("quantumLines"));
    if (item.get("maxHoldLines") != null) opts.maxHoldLines = asInt(item.get("maxHoldLines"));
    if (item.get("epoch") != null) opts.epoch = asInt(item.get("epoch"));
    opts.symbolKeys = Boolean.TRUE.equals(item.get("symbolKeys"));
    if (item.get("decideDrop") != null || Boolean.TRUE.equals(item.get("decideInject"))) {
      String drop = item.get("decideDrop") == null ? null : String.valueOf(item.get("decideDrop"));
      boolean inject = Boolean.TRUE.equals(item.get("decideInject"));
      opts.onDecide =
          ctx -> {
            if (ctx == null || !"line".equals(ctx.get("when"))) return null;
            if (drop != null && drop.equals(ctx.get("raw"))) return XaiopByteParser.Decide.DROP;
            if (inject && "INJECT".equals(ctx.get("raw"))) {
              return "#!xaiop/slice/v1\n{\"op\":\"seq\",\"sessionId\":\"sess\",\"id\":\"b\",\"seq\":1}\n>\nm:9\n.\n";
            }
            return null;
          };
    }
    if ("null".equals(item.get("span"))) {
      opts.annotationSpan = List.of((ann, view) -> null);
    } else if ("keep".equals(item.get("span"))) {
      opts.annotationSpan = List.of((ann, view) -> io.xaiop.stream.AnnotationSpan.KEEP);
    } else if ("remount".equals(item.get("span"))) {
      opts.annotationSpan =
          List.of((ann, view) -> Map.of("a", Map.of("replaced", true), "keep", 3));
    }
    opts.onSeatError = err -> errors.add(err.code());
    XaiopSession session = new XaiopSession(opts);
    ResumeWireLog resumeLog = Boolean.TRUE.equals(item.get("resumeLog")) ? new ResumeWireLog() : null;
    if (resumeLog != null) session.setResumeLog(resumeLog);
    List<Integer> socketHits = new ArrayList<>();
    List<Integer> seatHits = new ArrayList<>();
    if (item.get("socketBudget") != null) {
      session.socketBudget(asInt(item.get("socketBudget")));
      session.onSocketBudget(stats -> socketHits.add(1));
    }
    session.spine().onBudget(stats -> seatHits.add(1));
    if (Boolean.TRUE.equals(item.get("sessionHello"))) session.ingest(session.helloFrame());
    session.spine().onLimit(notice -> limits.add(1));

    if (item.get("open") instanceof Map<?, ?> open) {
      XaiopSession.SeatError err =
          assertThrows(XaiopSession.SeatError.class, () -> session.openSlice(mapOf(open)));
      assertEquals(item.get("error"), err.code(), name(item));
      return;
    }
    if (item.get("join") instanceof Map<?, ?> spec && item.get("steps") == null) {
      if (item.get("error") != null) {
        XaiopSession.SeatError err =
            assertThrows(XaiopSession.SeatError.class, () -> session.join(mapOf(spec)));
        assertEquals(item.get("error"), err.code(), name(item));
        return;
      }
      XaiopSession.Join job = session.join(mapOf(spec));
      if (item.get("joinStatus") != null) assertEquals(item.get("joinStatus"), job.status(), name(item));
      if (item.get("joinCode") != null) assertEquals(item.get("joinCode"), job.code(), name(item));
      return;
    }
    if (item.get("openWrite") != null) {
      session.ingest(session.helloFrame());
      List<Map<String, Object>> writes = new ArrayList<>();
      if (item.get("openWrite") instanceof List<?> list) {
        for (Object one : list) writes.add(mapOf(one));
      } else writes.add(mapOf(item.get("openWrite")));
      for (Map<String, Object> write : writes) {
        Map<String, Object> open = new LinkedHashMap<>();
        open.put("path", write.get("path"));
        open.put("id", write.get("id"));
        open.put("role", "producer");
        open.put("quantumLines", item.get("quantumLines"));
        session.openSlice(open).write(String.valueOf(write.get("text")));
      }
      String wire = session.takeOutbound().replace(": ", ":");
      if (item.get("outboundOmits") != null) assertFalse(wire.contains(String.valueOf(item.get("outboundOmits"))), name(item));
      if (item.get("outboundHas") instanceof List<?> needles) {
        for (Object needle : needles) assertTrue(wire.contains(String.valueOf(needle)), wire);
      }
      return;
    }
    if (item.get("expectCapabilitiesOmits") != null) {
      assertFalse(session.capabilities().contains(item.get("expectCapabilitiesOmits")), name(item));
    }
    XaiopSession.Join[] job = new XaiopSession.Join[1];
    List<String> budgetHits = new ArrayList<>();
    if (item.get("steps") instanceof List<?> steps) {
      for (Object raw : steps) {
        Map<String, Object> step = mapOf(raw);
        if (step.get("slice") instanceof Map<?, ?> body) {
          Map<String, Object> frame = mapOf(body);
          frame.put("sessionId", session.sessionId());
          session.ingest(ControlFrames.encodeSliceFrame(frame));
        }
        if (step.get("text") != null) session.ingest(String.valueOf(step.get("text")));
        if (Boolean.TRUE.equals(step.get("finish"))) session.finish();
        if (Boolean.TRUE.equals(step.get("close"))) session.close();
        if ("down".equals(step.get("transport"))) session.transportDown();
        if ("up".equals(step.get("transport"))) session.transportUp();
        if (step.get("lanes") != null) {
          try {
            session.lanes(mapOf(step.get("lanes")));
          } catch (XaiopSession.SeatError err) {
            errors.add(err.code());
          }
        }
        if (step.get("openSlice") != null) {
          try {
            session.openSlice(mapOf(step.get("openSlice")));
          } catch (XaiopSession.SeatError err) {
            errors.add(err.code());
          }
        }
        if (step.get("take") instanceof Map<?, ?> take) {
          String wire = session.takeOutbound().replace(": ", ":");
          if (Boolean.TRUE.equals(take.get("empty"))) assertEquals("", wire, name(item));
          if (take.get("omits") != null) assertFalse(wire.contains(String.valueOf(take.get("omits"))), wire);
          if (take.get("has") instanceof List<?> needles) {
            for (Object needle : needles) assertTrue(wire.contains(String.valueOf(needle)), wire);
          }
          if (take.get("order") instanceof List<?> order) {
            int at = 0;
            for (Object part : order) {
              int found = wire.indexOf(String.valueOf(part), at);
              assertTrue(found >= at, wire);
              at = found + String.valueOf(part).length();
            }
          }
        }
        if (step.get("writePhase") instanceof Map<?, ?> phase) {
          session.seat(strings(phase.get("path")), strings(phase.get("parent"))).writePhase(phase.get("value"));
        }
        if (step.get("write") instanceof Map<?, ?> write) {
          try {
            session.seat(strings(write.get("path")), strings(write.get("parent"))).write(String.valueOf(write.get("text")));
          } catch (XaiopSession.SeatError err) {
            errors.add(err.code());
          }
        }
        if (step.get("treeLimit") != null) session.spine().treeLimit(asInt(step.get("treeLimit")));
        if (step.get("watch") instanceof Map<?, ?> watch) {
          XaiopSession.Seat target =
              watch.get("seat") == null ? session.spine() : session.seat(strings(watch.get("seat")));
          target.watch(strings(watch.get("path")));
        }
        if (step.get("budget") instanceof Map<?, ?> budget) {
          XaiopSession.Seat target =
              budget.get("seat") == null ? session.spine() : session.seat(strings(budget.get("seat")));
          target.budget(asInt(budget.get("n")));
          String key = String.valueOf(budget.get("seat"));
          target.onBudget(stats -> budgetHits.add(key));
        }
        if (step.get("budgetHits") instanceof Map<?, ?> hits) {
          String key = String.valueOf(hits.get("seat"));
          int n = 0;
          for (String hit : budgetHits) if (hit.equals(key)) n++;
          assertEquals(asInt(hits.get("n")), n, name(item));
        }
        if (step.get("bufferLength") instanceof Map<?, ?> spec) {
          XaiopSession.Seat target =
              spec.get("seat") == null ? session.spine() : session.seat(strings(spec.get("seat")));
          assertEquals(asInt(spec.get("n")), target.bufferLength(), name(item));
        }
        if (step.get("phaseCount") instanceof Map<?, ?> phases) {
          XaiopSession.Seat seat = session.seat(strings(phases.get("seat")), strings(phases.get("parent")));
          assertEquals(asInt(phases.get("n")), seat.phaseEvents(), name(item));
        }
        if (step.get("sameRef") != null) {
          Object first = session.value();
          Object second = session.value();
          for (String seg : strings(step.get("sameRef"))) {
            first = ((Map<?, ?>) first).get(seg);
            second = ((Map<?, ?>) second).get(seg);
          }
          assertSame(first, second, name(item));
        }
        if (step.get("compact") instanceof Map<?, ?> compact) {
          XaiopSession.Seat target =
              compact.get("seat") == null ? session.spine() : session.seat(strings(compact.get("seat")));
          target.compact(!Boolean.FALSE.equals(compact.get("dropHistory")));
        }
        if (step.get("join") != null) job[0] = session.join(mapOf(step.get("join")));
        if (step.get("error") != null) assertTrue(errors.contains(String.valueOf(step.get("error"))), name(item) + " " + errors);
        if (Boolean.TRUE.equals(step.get("quiet"))) assertTrue(errors.isEmpty(), name(item) + " " + errors);
        if (step.get("spine") instanceof Map<?, ?> spine) {
          if (spine.get("state") != null) assertEquals(spine.get("state"), session.spine().state(), name(item));
          if (spine.get("reason") != null) assertEquals(spine.get("reason"), session.spine().reason(), name(item));
          if (spine.get("logSeq") != null) assertEquals(asInt(spine.get("logSeq")), session.spine().logSeq(), name(item));
          if (spine.containsKey("value")) assertEquals(spine.get("value"), session.spine().value(), name(item));
        }
        if (step.get("seat") instanceof Map<?, ?> spec) {
          XaiopSession.Seat seat = session.seat(strings(spec.get("path")), strings(spec.get("parent")));
          assertTrue(seat != null, name(item));
          if (spec.get("state") != null) assertEquals(spec.get("state"), seat.state(), name(item));
          if (spec.get("reason") != null) assertEquals(spec.get("reason"), seat.reason(), name(item));
          if (spec.get("logSeq") != null) assertEquals(asInt(spec.get("logSeq")), seat.logSeq(), name(item));
          if (spec.get("epoch") != null) assertEquals(asInt(spec.get("epoch")), asInt(seat.trace().get("epoch")), name(item));
          if (spec.get("transport") != null) assertEquals(spec.get("transport"), seat.transport(), name(item));
          if (spec.containsKey("value")) assertEquals(spec.get("value"), seat.value(), name(item));
        }
        if (step.get("seatMissing") != null) assertNull(session.seat(strings(step.get("seatMissing"))), name(item));
        if (step.get("joinStatus") != null) assertEquals(step.get("joinStatus"), job[0].status(), name(item));
        if (step.get("joinCode") != null) assertEquals(step.get("joinCode"), job[0].code(), name(item));
        if (step.get("sessionValue") != null) assertEquals(step.get("sessionValue"), session.value(), name(item));
        if (step.get("socketHits") != null) assertEquals(asInt(step.get("socketHits")), socketHits.size(), name(item));
        if (step.get("seatHits") != null) assertEquals(asInt(step.get("seatHits")), seatHits.size(), name(item));
        if (step.get("seatHitsMin") != null) assertTrue(seatHits.size() >= asInt(step.get("seatHitsMin")), name(item));
        if (Boolean.TRUE.equals(step.get("limitQuiet"))) assertTrue(limits.isEmpty(), name(item));
        if (Boolean.TRUE.equals(step.get("eventsEmpty"))) assertTrue(session.spine().events().isEmpty(), name(item));
        if (Boolean.TRUE.equals(step.get("escapeEmpty"))) assertTrue(session.spine().escapePaths().isEmpty(), name(item));
        if (step.get("escapeHas") != null) assertTrue(session.spine().escapePaths().contains(String.valueOf(step.get("escapeHas"))), name(item));
        if (step.get("escapeOmits") != null) assertFalse(session.spine().escapePaths().contains(String.valueOf(step.get("escapeOmits"))), name(item));
        if (step.get("resumeAfter") instanceof Map<?, ?> resume && resumeLog != null) {
          Map<String, Object> idn = new LinkedHashMap<>();
          idn.put("sessionId", session.sessionId());
          idn.put("path", resume.get("path") == null ? List.of() : resume.get("path"));
          idn.put("parent", resume.get("parent") == null ? List.of() : resume.get("parent"));
          idn.put("id", resume.get("id") == null ? "" : resume.get("id"));
          String wire = resumeLog.wiresAfter(asInt(resume.get("fromSeq")), idn);
          if (resume.get("omits") != null) assertFalse(wire.contains(String.valueOf(resume.get("omits"))), wire);
          if (resume.get("has") instanceof List<?> needles) {
            for (Object needle : needles) assertTrue(wire.contains(String.valueOf(needle)), wire);
          }
        }
        if (step.get("joinValue") instanceof Map<?, ?> jv) {
          assertEquals(jv.get("value"), job[0].result().get(asInt(jv.get("index"))).get("value"), name(item));
        }
        if (step.get("valueOmits") != null) {
          @SuppressWarnings("unchecked")
          Map<String, Object> value = (Map<String, Object>) session.value();
          assertFalse(value.containsKey(String.valueOf(step.get("valueOmits"))), name(item));
        }
        if (Boolean.TRUE.equals(step.get("limitNotified"))) assertTrue(limits.size() >= 1, name(item));
      }
    }
  }

  private static String name(Map<String, Object> item) {
    return String.valueOf(item.get("name"));
  }

  private static Map<String, Object> mapOf(Object value) {
    Map<String, Object> out = new LinkedHashMap<>();
    if (value instanceof Map<?, ?> map) {
      for (Map.Entry<?, ?> e : map.entrySet()) out.put(String.valueOf(e.getKey()), e.getValue());
    }
    return out;
  }

  private static List<String> strings(Object value) {
    List<String> out = new ArrayList<>();
    if (value instanceof List<?> list) for (Object item : list) out.add(String.valueOf(item));
    return out;
  }

  private static int asInt(Object value) {
    if (value instanceof Integer i) return i;
    if (value instanceof Long l) return l.intValue();
    if (value instanceof Double d) return d.intValue();
    if (value instanceof Number n) return n.intValue();
    throw new IllegalArgumentException(String.valueOf(value));
  }
}
