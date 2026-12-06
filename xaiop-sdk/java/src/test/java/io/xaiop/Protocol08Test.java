package io.xaiop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.fail;

import io.xaiop.internal.Parser;
import io.xaiop.stream.LineIntercept;
import io.xaiop.stream.LineKind;
import io.xaiop.stream.Materialize;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.Paths;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

/** Shared protocol 0.8 corpus. Trees and wires follow the Node SDK; the fixture is not edited. */
class Protocol08Test {

  @Test
  @SuppressWarnings("unchecked")
  void protocol08Corpus() throws Exception {
    Map<String, Object> doc =
        (Map<String, Object>)
            Json.parse(Files.readString(corpus(), StandardCharsets.UTF_8));
    List<Map<String, Object>> cases = (List<Map<String, Object>>) doc.get("cases");
    for (Map<String, Object> c : cases) {
      String id = String.valueOf(c.get("id"));
      try {
        runCase(c);
      } catch (AssertionError | RuntimeException e) {
        fail(id + ": " + e.getMessage(), e);
      }
    }
  }

  @Test
  void lineKindsKeepOldIdsAndNameNewOperators() {
    assertEquals(LineKind.CONTENT, "content");
    assertEquals(LineKind.SELECT, "select");
    assertEquals(LineKind.INSERT, LineIntercept.classifyLine("+2").kind());
    assertEquals(LineKind.MOVE, LineIntercept.classifyLine("~a>>b").kind());
    assertEquals(LineKind.COPY, LineIntercept.classifyLine("^a>>b").kind());
    assertEquals(LineKind.RENAME, LineIntercept.classifyLine("%a>b").kind());
    assertEquals(LineKind.CONTENT, LineIntercept.classifyLine("+2:x").kind());
    assertEquals(LineKind.CONTENT, LineIntercept.classifyLine("+count:1").kind());
    assertEquals(LineKind.CONTENT, LineIntercept.classifyLine("'k:v").kind());
    assertEquals(LineKind.UNKNOWN, LineIntercept.classifyLine("'item value").kind());
    assertEquals(LineKind.SELECT, LineIntercept.classifyLine("?'item").kind());
  }

  @Test
  @SuppressWarnings("unchecked")
  void renameAndMoveKeepTheSameValue() {
    Parse.LiveXaiopParser live = new Parse.LiveXaiopParser();
    live.feedText(">\n>holder\n>child\nn:1\n<\n");
    Map<String, Object> holder = (Map<String, Object>) ((Map<String, Object>) live.value()).get("holder");
    Object child = holder.get("child");
    live.feedLine("%child>kid");
    assertSame(child, ((Map<String, Object>) ((Map<String, Object>) live.value()).get("holder")).get("kid"));

    Parse.LiveXaiopParser box = new Parse.LiveXaiopParser();
    box.feedText(">\n>arr-\n>\nid:a\n<\n<\n");
    Object obj = ((List<Object>) ((Map<String, Object>) box.value()).get("arr")).get(0);
    box.feedLine("~arr>?0>>dest");
    assertSame(obj, ((Map<String, Object>) box.value()).get("dest"));
    assertEquals(List.of(), ((Map<String, Object>) box.value()).get("arr"));
  }

  @Test
  void oneIndexRangeIsStillBroadcast() {
    Parse.LiveXaiopParser live = new Parse.LiveXaiopParser();
    live.feedText(">\n>rows-\n>\nn:1\n<\n?0..0\n");
    assertEquals(1, live.cursorInfos().size());
    assertThrows(XaiopSyntaxError.class, () -> live.feedLine("+0"));
  }

  @SuppressWarnings("unchecked")
  private static void runCase(Map<String, Object> c) {
    String kind = String.valueOf(c.get("kind"));
    boolean symbolKeys = Boolean.TRUE.equals(c.get("symbolKeys"));
    ParseOptions parseOpts = ParseOptions.of(false, symbolKeys);
    Ops.Options genOpts = Ops.Options.of(symbolKeys);
    if ("generate".equals(kind)) {
      if (c.containsKey("absolute")) {
        String wire = Encode.encodeAbsolute(c.get("absolute"), genOpts);
        assertWire(c, wire);
        Fixtures.assertTree(
            c.get("expect"),
            Materialize.materializeSnapshot(Parse.parse(wire, parseOpts)),
            String.valueOf(c.get("id")));
        return;
      }
      List<XaiopOp> named = ops(c.get("named"));
      XaiopStatement statement = statement(c.get("statement"));
      if (Boolean.TRUE.equals(c.get("error"))) {
        assertThrows(XaiopEncodeError.class, () -> Ops.compile(named, genOpts));
        assertThrows(XaiopEncodeError.class, () -> Ops.compileStatement(statement, genOpts));
        assertThrows(
            XaiopEncodeError.class, () -> Ops.compileChanges(changes(c.get("event")), genOpts));
        return;
      }
      List<String> wires = new ArrayList<>();
      wires.add(Ops.compile(named, genOpts));
      wires.add(Ops.compileStatement(statement, genOpts));
      if (c.containsKey("event")) wires.add(Ops.compileChanges(changes(c.get("event")), genOpts));
      for (String wire : wires) assertWire(c, wire);
      String prefix = c.get("prefix") == null ? "" : String.valueOf(c.get("prefix"));
      Fixtures.assertTree(
          c.get("expect"),
          Materialize.materializeSnapshot(Parse.parse(prefix + str(c, "expectWire"), parseOpts)),
          String.valueOf(c.get("id")));
      return;
    }
    if ("parse_error".equals(kind)) {
      assertThrows(XaiopSyntaxError.class, () -> Parse.parse(str(c, "wire"), parseOpts));
      return;
    }
    if ("rollback".equals(kind)) {
      Parse.LiveXaiopParser live = new Parse.LiveXaiopParser(parseOpts);
      String prefix = c.get("prefix") == null ? "" : String.valueOf(c.get("prefix"));
      if (!prefix.isEmpty()) live.feedText(prefix);
      Object before = Materialize.materializeSnapshot(live.value());
      List<Map<String, Object>> cursors = cursorMaps(live.cursorInfos());
      assertThrows(XaiopSyntaxError.class, () -> live.feedLine(str(c, "line")));
      Fixtures.assertTree(
          c.get("expect"), Materialize.materializeSnapshot(live.value()), String.valueOf(c.get("id")));
      Fixtures.assertTree(c.get("expect"), before, String.valueOf(c.get("id")));
      if (c.get("cursor") != null) {
        Fixtures.assertTree(c.get("cursor"), cursorMaps(live.cursorInfos()), String.valueOf(c.get("id")));
      } else {
        Fixtures.assertTree(cursors, cursorMaps(live.cursorInfos()), String.valueOf(c.get("id")));
      }
      return;
    }
    if (!"parse".equals(kind)) fail("unknown kind " + kind);
    Object parsed = Materialize.materializeSnapshot(Parse.parse(str(c, "wire"), parseOpts));
    Fixtures.assertTree(c.get("expect"), parsed, String.valueOf(c.get("id")));
    Parse.LiveXaiopParser live = new Parse.LiveXaiopParser(parseOpts);
    live.feedText(str(c, "wire"));
    Fixtures.assertTree(
        c.get("expect"), Materialize.materializeSnapshot(live.value()), String.valueOf(c.get("id")));
    if (c.get("cursor") != null) {
      Fixtures.assertTree(c.get("cursor"), cursorMaps(live.cursorInfos()), String.valueOf(c.get("id")));
    }
  }

  private static void assertWire(Map<String, Object> c, String wire) {
    String want = str(c, "expectWire");
    if (!wire.equals(want)) {
      fail(
          c.get("id")
              + " wire mismatch\ngot "
              + Json.stringify(wire)
              + "\nwant "
              + Json.stringify(want));
    }
  }

  private static List<Map<String, Object>> cursorMaps(List<Parser.CursorInfo> infos) {
    List<Map<String, Object>> out = new ArrayList<>();
    for (Parser.CursorInfo info : infos) {
      Map<String, Object> row = new LinkedHashMap<>();
      row.put("path", info.path);
      row.put("kind", info.kind);
      row.put("length", info.length);
      out.add(row);
    }
    return out;
  }

  private static List<XaiopOp> ops(Object raw) {
    List<XaiopOp> out = new ArrayList<>();
    if (raw instanceof List<?> list) {
      for (Object item : list) out.add(op(item));
    } else {
      out.add(op(raw));
    }
    return out;
  }

  private static List<XaiopChange> changes(Object raw) {
    List<XaiopChange> out = new ArrayList<>();
    if (raw instanceof List<?> list) {
      for (Object item : list) out.add(change(item));
    } else {
      out.add(change(raw));
    }
    return out;
  }

  @SuppressWarnings("unchecked")
  private static XaiopOp op(Object raw) {
    Map<String, Object> m = (Map<String, Object>) raw;
    return new XaiopOp(
        str(m, "op"),
        segments(m.get("path"), m.containsKey("path")),
        segments(m.get("to"), m.containsKey("to")),
        select(m.get("select"), m.containsKey("select")),
        m.get("address") == null ? null : String.valueOf(m.get("address")),
        integer(m.get("index")),
        m.get("old") == null ? null : String.valueOf(m.get("old")),
        m.get("new") == null ? null : String.valueOf(m.get("new")),
        m.get("value") == null ? null : element(m.get("value")));
  }

  @SuppressWarnings("unchecked")
  private static XaiopStatement statement(Object raw) {
    Map<String, Object> m = (Map<String, Object>) raw;
    return new XaiopStatement(
        str(m, "verb"),
        segments(m.get("path"), m.containsKey("path")),
        segments(m.get("to"), m.containsKey("to")),
        select(m.get("select"), m.containsKey("select")),
        m.get("address") == null ? null : String.valueOf(m.get("address")),
        integer(m.get("index")),
        m.get("old") == null ? null : String.valueOf(m.get("old")),
        m.get("new") == null ? null : String.valueOf(m.get("new")),
        m.get("value") == null ? null : element(m.get("value")));
  }

  @SuppressWarnings("unchecked")
  private static XaiopChange change(Object raw) {
    Map<String, Object> m = (Map<String, Object>) raw;
    return new XaiopChange(
        str(m, "verb"),
        segments(m.get("path"), m.containsKey("path")),
        segments(m.get("to"), m.containsKey("to")),
        select(m.get("select"), m.containsKey("select")),
        m.get("address") == null ? null : String.valueOf(m.get("address")),
        integer(m.get("index")),
        m.get("old") == null ? null : String.valueOf(m.get("old")),
        m.get("new") == null ? null : String.valueOf(m.get("new")),
        m.get("value") == null ? null : element(m.get("value")));
  }

  @SuppressWarnings("unchecked")
  private static List<XaiopSegment> segments(Object raw, boolean present) {
    if (!present || raw == null) return null;
    List<XaiopSegment> out = new ArrayList<>();
    for (Object item : (List<Object>) raw) {
      Map<String, Object> seg = (Map<String, Object>) item;
      String kind = str(seg, "kind");
      out.add(
          switch (kind) {
            case "key" -> XaiopSegment.key(str(seg, "key"));
            case "index" -> XaiopSegment.index(integer(seg.get("index")));
            case "address" -> XaiopSegment.address(str(seg, "address"));
            default -> throw new XaiopEncodeError("unknown path segment kind: " + kind);
          });
    }
    return out;
  }

  @SuppressWarnings("unchecked")
  private static XaiopSelect select(Object raw, boolean present) {
    if (!present || raw == null) return null;
    Map<String, Object> sel = (Map<String, Object>) raw;
    String kind = str(sel, "kind");
    return switch (kind) {
      case "index" -> XaiopSelect.index(integer(sel.get("index")));
      case "range" -> XaiopSelect.range(integer(sel.get("start")), integer(sel.get("end")));
      case "last" -> XaiopSelect.last();
      case "address" -> XaiopSelect.address(str(sel, "address"));
      case "field" ->
          XaiopSelect.field(
              str(sel, "key"), sel.containsKey("value") ? JsonSlot.of(sel.get("value")) : null);
      default -> throw new XaiopEncodeError("unknown select kind: " + kind);
    };
  }

  @SuppressWarnings("unchecked")
  private static XaiopElement element(Object raw) {
    if (!(raw instanceof Map<?, ?>)) {
      throw new XaiopEncodeError("value must be {scalar}, {object}, or {array}");
    }
    Map<String, Object> value = (Map<String, Object>) raw;
    boolean scalar = value.containsKey("scalar");
    boolean object = value.containsKey("object");
    boolean array = value.containsKey("array");
    int n = (scalar ? 1 : 0) + (object ? 1 : 0) + (array ? 1 : 0);
    if (n != 1) {
      throw new XaiopEncodeError("value must be exactly one of {scalar}, {object}, or {array}");
    }
    if (scalar) return XaiopElement.scalar(JsonSlot.of(value.get("scalar")));
    if (object) {
      List<XaiopElement.Field> fields = new ArrayList<>();
      Object rawFields = value.get("object");
      if (!(rawFields instanceof List<?> list)) {
        throw new XaiopEncodeError("object fields must be an ordered array");
      }
      for (Object item : list) {
        if (!(item instanceof Map<?, ?> field)) {
          throw new XaiopEncodeError("object field must be {key, value}");
        }
        Map<String, Object> row = (Map<String, Object>) field;
        if (!(row.get("key") instanceof String key)) {
          throw new XaiopEncodeError("object field must be {key, value}");
        }
        fields.add(new XaiopElement.Field(key, element(row.get("value"))));
      }
      return XaiopElement.object(fields);
    }
    Object rawItems = value.get("array");
    if (!(rawItems instanceof List<?> list)) {
      throw new XaiopEncodeError("array elements must be an array");
    }
    List<XaiopElement> items = new ArrayList<>();
    for (Object item : list) items.add(element(item));
    return XaiopElement.array(items);
  }

  private static Integer integer(Object value) {
    if (value == null) return null;
    if (value instanceof Number n) return n.intValue();
    throw new XaiopEncodeError("index must be a non-negative integer");
  }

  private static String str(Map<String, Object> c, String key) {
    Object value = c.get(key);
    return value == null ? "" : String.valueOf(value);
  }

  private static Path corpus() {
    Path dir = Paths.get("").toAbsolutePath();
    for (Path p = dir; p != null; p = p.getParent()) {
      Path a = p.resolve("conformance").resolve("protocol-0.8").resolve("cases.json");
      Path b = p.resolve("xaiop-sdk").resolve("conformance").resolve("protocol-0.8").resolve("cases.json");
      if (Files.isRegularFile(a)) return a;
      if (Files.isRegularFile(b)) return b;
    }
    throw new IllegalStateException("conformance/protocol-0.8/cases.json not found above " + dir);
  }
}
