package io.xaiop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.HexFormat;
import java.util.List;
import java.util.Map;
import java.util.TreeMap;
import org.junit.jupiter.api.Test;

class ByteParseTest {
  @SuppressWarnings("unchecked")
  private static Map<String, Object> corpus() throws Exception {
    String text =
        Files.readString(Path.of("..", "conformance", "byte-parse", "cases.json"));
    return (Map<String, Object>) Json.parse(text);
  }

  private static String canon(Object value) {
    if (value == null) return "null";
    if (value instanceof XaiopFragment frag) return canon(Map.of("$fragment", frag.getEntries()));
    if (value instanceof Boolean b) return b ? "true" : "false";
    if (value instanceof String s) return Json.stringify(s);
    if (value instanceof Number n) {
      if (n instanceof Double || n instanceof Float) {
        double d = n.doubleValue();
        if (!Double.isInfinite(d) && d == Math.rint(d) && Math.abs(d) < 9.0e15) {
          return Long.toString((long) d);
        }
        return Json.stringify(n);
      }
      return Long.toString(n.longValue());
    }
    if (value instanceof List<?> list) {
      StringBuilder sb = new StringBuilder("[");
      for (int i = 0; i < list.size(); i++) {
        if (i > 0) sb.append(',');
        sb.append(canon(list.get(i)));
      }
      return sb.append(']').toString();
    }
    if (value instanceof Map<?, ?> map) {
      TreeMap<String, Object> sorted = new TreeMap<>();
      for (Map.Entry<?, ?> e : map.entrySet()) sorted.put(String.valueOf(e.getKey()), e.getValue());
      StringBuilder sb = new StringBuilder("{");
      boolean first = true;
      for (Map.Entry<String, Object> e : sorted.entrySet()) {
        if (!first) sb.append(',');
        first = false;
        sb.append(Json.stringify(e.getKey())).append(':').append(canon(e.getValue()));
      }
      return sb.append('}').toString();
    }
    throw new IllegalArgumentException(String.valueOf(value));
  }

  @SuppressWarnings("unchecked")
  private static String project(List<Map<String, Object>> events) {
    List<Object> structural = new ArrayList<>();
    List<Map<String, Object>> texts = new ArrayList<>();
    for (Map<String, Object> ev : events) {
      String type = (String) ev.get("type");
      if ("error".equals(type)) continue;
      if ("content-text".equals(type)) {
        String key = canon(List.of(ev.get("key"), ev.get("paths")));
        if (!texts.isEmpty() && key.equals(texts.get(texts.size() - 1).get("key"))) {
          Map<String, Object> last = texts.get(texts.size() - 1);
          last.put("text", last.get("text") + (String) ev.get("text"));
        } else {
          Map<String, Object> row = new TreeMap<>();
          row.put("key", key);
          row.put("text", ev.get("text"));
          texts.add(row);
        }
      } else {
        structural.add(ev);
      }
    }
    return canon(structural) + "|" + canon(texts);
  }

  @Test
  @SuppressWarnings("unchecked")
  void corpusModesTreesAndByteSplits() throws Exception {
    Map<String, Object> corpus = corpus();
    assertEquals(1, ((Number) corpus.get("version")).intValue());
    List<Map<String, Object>> cases = (List<Map<String, Object>>) corpus.get("cases");
    assertTrue(cases.size() >= 90);
    for (Map<String, Object> entry : cases) {
      String name = (String) entry.get("name");
      boolean symbolKeys = Boolean.TRUE.equals(entry.get("symbolKeys"));
      boolean demux = Boolean.TRUE.equals(entry.get("demuxControl"));
      String recover = entry.get("recover") instanceof String s ? s : "off";
      List<String> modes = (List<String>) entry.get("modes");
      List<Map<String, Object>> steps = (List<Map<String, Object>>) entry.get("steps");
      for (String mode : modes) {
        XaiopByteParser parser = new XaiopByteParser(mode, symbolKeys, demux, recover).retainEvents();
        for (Map<String, Object> step : steps) {
          int start = parser.events().size();
          XaiopByteError error = null;
          try {
            for (String hex : (List<String>) step.get("chunksHex")) {
              parser.push(HexFormat.of().parseHex(hex));
            }
            if (Boolean.TRUE.equals(step.get("finish"))) parser.finish();
          } catch (XaiopByteError err) {
            error = err;
          }
          List<Map<String, Object>> got = parser.events().subList(start, parser.events().size());
          assertEquals(canon(step.get("events")), canon(got), name + " " + mode);
          Map<String, Object> expectedErr = (Map<String, Object>) step.get("error");
          if (expectedErr != null) {
            assertTrue(error != null, name);
            assertEquals(expectedErr.get("code"), error.code, name);
            assertEquals(((Number) expectedErr.get("line")).intValue(), error.line.intValue(), name);
          } else {
            assertNull(error, name);
          }
        }
        if (entry.containsKey("tree") && "addressable".equals(mode)) {
          assertEquals(canon(entry.get("tree")), canon(parser.value()), name);
        }
      }
      String recoverMode = entry.get("recover") instanceof String s ? s : "off";
      if ("off".equals(recoverMode)) {
        for (Map<String, Object> step : steps) {
          for (Map<String, Object> ev : (List<Map<String, Object>>) step.get("events")) {
            assertTrue(!"recover".equals(ev.get("type")) && !"content-cancel".equals(ev.get("type")), name);
          }
        }
      }
      if ("guess-legal-untouched".equals(name)) {
        for (Map<String, Object> step : steps) {
          for (Map<String, Object> ev : (List<Map<String, Object>>) step.get("events")) {
            assertTrue(!"recover".equals(ev.get("type")), name);
          }
        }
      }
      if ("structure-drop-escape".equals(name)) {
        boolean cancel = false;
        for (Map<String, Object> ev : (List<Map<String, Object>>) steps.get(0).get("events")) {
          if ("content-cancel".equals(ev.get("type"))) cancel = true;
        }
        assertTrue(cancel, name);
      }
      if (Boolean.TRUE.equals(entry.get("compareParseSync")) && modes.contains("addressable")) {
        Object parsed = Parse.parse(wire(entry), ParseOptions.of(false, symbolKeys));
        assertEquals(canon(entry.get("tree")), canon(parsed), name + " parse");
      }
      if (Boolean.TRUE.equals(entry.get("expectParseSyncError"))) {
        assertThrows(
            XaiopSyntaxError.class,
            () -> Parse.parse(wire(entry), ParseOptions.of(false, symbolKeys)),
            name);
      }
      if (Boolean.TRUE.equals(entry.get("splitStable"))) {
        byte[] raw = HexFormat.of().parseHex(hexAll(steps));
        boolean finish = Boolean.TRUE.equals(steps.get(steps.size() - 1).get("finish"));
        for (String mode : modes) {
          XaiopByteParser whole = new XaiopByteParser(mode, symbolKeys, demux, recover).retainEvents();
          XaiopByteParser split = new XaiopByteParser(mode, symbolKeys, demux, recover).retainEvents();
          for (Map<String, Object> step : steps) {
            for (String hex : (List<String>) step.get("chunksHex")) {
              whole.push(HexFormat.of().parseHex(hex));
            }
          }
          if (finish) whole.finish();
          for (int i = 0; i < raw.length; i++) split.push(new byte[] {raw[i]});
          if (finish) split.finish();
          assertEquals(project(whole.events()), project(split.events()), name + " " + mode);
          if ("addressable".equals(mode)) {
            assertEquals(canon(whole.value()), canon(split.value()), name);
          }
        }
      }
    }
  }

  @Test
  void sinkAppendReplaceClone() {
    List<String> texts = new ArrayList<>();
    List<Object> commits = new ArrayList<>();
    List<Object> clones = new ArrayList<>();
    boolean[] saw = {false};
    XaiopByteParser.Sink sink = new XaiopByteParser.Sink("addressable", false, false);
    sink.on(List.of("article", "body", "text"), "append", (text, ev) -> texts.add(text), null);
    sink.on(
        List.of("n"),
        "replace",
        (text, ev) -> saw[0] = true,
        (value, ev) -> commits.add(value));
    sink.on(List.of("n"), "clone", null, (value, ev) -> clones.add(value));
    sink.push(">\n>article\n>body\ntext:hel");
    sink.push("lo\n<\n<\nn:1");
    sink.push("2\n");
    sink.finish();
    assertEquals(List.of("hel", "lo"), texts);
    assertEquals(false, saw[0]);
    assertEquals(List.of(12), commits);
    assertEquals(List.of(12), clones);
    assertEquals(
        canon(Map.of("article", Map.of("body", Map.of("text", "hello")), "n", 12)),
        canon(sink.value()));
  }

  @Test
  void sinkPathsAreExactAndWalkHasNoTree() {
    List<String> texts = new ArrayList<>();
    List<String> nested = new ArrayList<>();
    XaiopByteParser.Sink sink = new XaiopByteParser.Sink("addressable", false, false);
    sink.on(List.of("obj"), "append", (text, ev) -> texts.add(text), null);
    sink.on(List.of("obj", "k"), "append", (text, ev) -> nested.add(text), null);
    sink.push(">\n>obj\nk:hello\n");
    sink.finish();
    assertEquals(List.of(), texts);
    assertEquals(List.of("hello"), nested);
    XaiopByteParser walk = new XaiopByteParser("walk", false, false);
    walk.push("k:1\n");
    walk.finish();
    XaiopByteError noTree = assertThrows(XaiopByteError.class, walk::value);
    assertEquals("no-tree", noTree.code);
    XaiopByteError closed = assertThrows(XaiopByteError.class, () -> walk.push("a"));
    assertEquals("closed", closed.code);
  }

  @Test
  void sinkCancelRecoverAndOnEvent() {
    List<String> k = new ArrayList<>();
    List<String> other = new ArrayList<>();
    List<String> types = new ArrayList<>();
    boolean[] flags = {false, false};
    XaiopByteParser.Sink dropped = new XaiopByteParser.Sink("addressable", false, false, "structure");
    dropped.onEvent((ev) -> types.add((String) ev.get("type")));
    dropped.on(
        List.of("k"),
        "append",
        (text, ev) -> k.add("text:" + text),
        null,
        (ev) -> k.add("cancel"),
        (ev) -> k.add("recover:" + ev.get("action")));
    dropped.on(
        List.of("m"),
        "append",
        (text, ev) -> other.add(text),
        null,
        (ev) -> other.add("cancel"),
        (ev) -> other.add("recover"));
    dropped.on(
        List.of("k"),
        "replace",
        (text, ev) -> flags[0] = true,
        null,
        (ev) -> flags[1] = true,
        null);
    dropped.push(">\nk:ab\\q\nm:2\n");
    dropped.finish();
    assertEquals(List.of("text:abq", "cancel", "recover:drop"), k);
    assertEquals(List.of("2"), other);
    assertEquals(false, flags[0]);
    assertEquals(true, flags[1]);
    assertTrue(types.contains("structure") && types.contains("content-cancel") && types.contains("recover"));

    List<String> rewritten = new ArrayList<>();
    XaiopByteParser.Sink guessed = new XaiopByteParser.Sink("addressable", false, false, "guess");
    guessed.on(
        List.of("k"),
        "append",
        (text, ev) -> rewritten.add("text:" + text),
        null,
        (ev) -> rewritten.add("cancel"),
        (ev) -> rewritten.add("recover:" + ev.get("action")));
    guessed.push("k:ab\\q\n");
    guessed.finish();
    assertEquals(List.of("text:abq", "cancel", "recover:rewrite", "text:abq"), rewritten);
  }

  @Test
  @SuppressWarnings("unchecked")
  void acceptanceLocksRecoveryTreesAndSinkEdges() {
    record Sample(String recover, String wire, Object tree) {}
    List<Sample> samples =
        List.of(
            new Sample("structure", ">\nk:ab\\q\nm:2\n", Map.of("m", 2)),
            new Sample(
                "structure",
                ">\n>article\n>bo dy\n>x\nk:1\n<\n<\ntitle:ok\n",
                Map.of("article", Map.of("title", "ok"))),
            new Sample(
                "structure",
                ">\n>article\n>bo dy\nk:1\n.\ntitle:ok\n",
                Map.of("article", Map.of(), "title", "ok")),
            new Sample("structure", "=nope\nk:1\n", Map.of("$fragment", Map.of("k", 1))),
            new Sample("structure", "text:ab\\", Map.of()),
            new Sample("guess", ">>item\nk:1\n", Map.of("$fragment", Map.of("item", Map.of("k", 1)))),
            new Sample("guess", ">\n:12\n", Map.of("_", List.of(12))),
            new Sample(
                "guess",
                "=meta\nname:a\n",
                Map.of("$fragment", Map.of("meta", Map.of("name", "a")))),
            new Sample("guess", "k:ab\\q\n", Map.of("$fragment", Map.of("k", "abq"))),
            new Sample("guess", ">\nk:1\n", Map.of("k", 1)),
            new Sample(
                "guess",
                ">\n>box-\n>item\nk:1\n",
                Map.of("box", List.of(), "item", Map.of("k", 1))),
            new Sample("guess", "a:1\n>\nb:2\n", Map.of("$fragment", Map.of("a", 1, "b", 2))),
            new Sample("guess", ">\n&\nk:1\n", Map.of("k", 1)),
            new Sample("guess", "-\n?2\n", List.of(Map.of(), Map.of(), Map.of())));
    for (Sample sample : samples) {
      XaiopByteParser parser = new XaiopByteParser("addressable", false, false, sample.recover);
      parser.push(sample.wire);
      parser.finish();
      assertEquals(canon(sample.tree), canon(parser.value()), sample.wire);
    }

    XaiopByteError strict =
        assertThrows(
            XaiopByteError.class,
            () -> new XaiopByteParser("addressable", false, false).push("k:ab\\q\n"));
    assertEquals("syntax", strict.code);

    XaiopByteParser walk = new XaiopByteParser("walk", false, false, "guess");
    walk.push("k:1\n");
    walk.finish();
    XaiopByteError noTree = assertThrows(XaiopByteError.class, walk::value);
    assertEquals("no-tree", noTree.code);

    String wire = ">\nk:ab\\q\nm:2\n";
    XaiopByteParser direct = new XaiopByteParser("addressable", false, false, "structure").retainEvents();
    direct.push(wire);
    direct.finish();
    List<String> seen = new ArrayList<>();
    XaiopByteParser.Sink sink = new XaiopByteParser.Sink("addressable", false, false, "structure");
    sink.onEvent((ev) -> seen.add((String) ev.get("type")));
    sink.on(
        List.of("k", "x"),
        "append",
        null,
        null,
        (ev) -> {
          throw new AssertionError("prefix path must not cancel");
        },
        (ev) -> {
          throw new AssertionError("prefix path must not recover");
        });
    sink.push(wire);
    sink.finish();
    List<String> directTypes = new ArrayList<>();
    for (Map<String, Object> ev : direct.events()) directTypes.add((String) ev.get("type"));
    assertEquals(directTypes, seen);

    boolean[] recovered = {false};
    XaiopByteParser.Sink skip = new XaiopByteParser.Sink("addressable", false, false, "structure");
    skip.on(
        List.of("article"),
        "append",
        null,
        null,
        null,
        (ev) -> recovered[0] = true);
    skip.push(">\n>article\n>bo dy\nk:1\n<\ntitle:ok\n");
    skip.finish();
    assertEquals(false, recovered[0]);
    assertEquals(canon(Map.of("article", Map.of("title", "ok"))), canon(skip.value()));
  }

  @Test
  void failedParserStaysClosed() {
    XaiopByteParser parser = new XaiopByteParser("walk", false, false);
    XaiopByteError first = assertThrows(XaiopByteError.class, () -> parser.push("="));
    assertEquals("address-operator", first.code);
    XaiopByteError second = assertThrows(XaiopByteError.class, () -> parser.push("a"));
    assertEquals("closed", second.code);
  }

  @SuppressWarnings("unchecked")
  private static String wire(Map<String, Object> entry) {
    List<Map<String, Object>> steps = (List<Map<String, Object>>) entry.get("steps");
    return new String(HexFormat.of().parseHex(hexAll(steps)), StandardCharsets.UTF_8);
  }

  @SuppressWarnings("unchecked")
  private static String hexAll(List<Map<String, Object>> steps) {
    StringBuilder sb = new StringBuilder();
    for (Map<String, Object> step : steps) {
      for (String hex : (List<String>) step.get("chunksHex")) sb.append(hex);
    }
    return sb.toString();
  }
}
