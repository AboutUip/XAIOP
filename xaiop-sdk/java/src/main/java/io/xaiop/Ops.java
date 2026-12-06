package io.xaiop;

import io.xaiop.internal.Encoder;
import io.xaiop.internal.LabelEscape;

import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;

/**
 * Protocol 0.8 line generator.
 *
 * <p>Statements and changes reduce to ordered ops, then {@link #compile} writes the wire. The
 * generator does not diff trees, assign addresses, or merge. Scalar bytes come from the same
 * formatters as {@link Encode}. {@code symbolKeys} is the only option and defaults off.
 */
public final class Ops {
  private static final Map<String, String> STATEMENT_OP = Map.of(
      "insert", XaiopOpKind.APPEND,
      "insert_at", XaiopOpKind.INSERT_AT,
      "update", XaiopOpKind.UPDATE,
      "delete", XaiopOpKind.DELETE,
      "rename", XaiopOpKind.RENAME,
      "move", XaiopOpKind.MOVE,
      "copy", XaiopOpKind.COPY,
      "select", XaiopOpKind.SELECT);

  private static final Map<String, String> CHANGE_OP = Map.of(
      "append", XaiopOpKind.APPEND,
      "insert", XaiopOpKind.INSERT_AT,
      "set", XaiopOpKind.UPDATE,
      "delete", XaiopOpKind.DELETE,
      "rename", XaiopOpKind.RENAME,
      "move", XaiopOpKind.MOVE,
      "copy", XaiopOpKind.COPY);

  private static final Map<String, Set<String>> USED = Map.of(
      XaiopOpKind.APPEND, Set.of("path", "address", "value"),
      XaiopOpKind.INSERT_AT, Set.of("path", "address", "value", "index"),
      XaiopOpKind.UPDATE, Set.of("path", "select", "value"),
      XaiopOpKind.DELETE, Set.of("path", "select"),
      XaiopOpKind.RENAME, Set.of("path", "old", "new"),
      XaiopOpKind.MOVE, Set.of("path", "to"),
      XaiopOpKind.COPY, Set.of("path", "to"),
      XaiopOpKind.SELECT, Set.of("path", "select"));

  private static final String[] SHAPE_KEYS =
      {"path", "to", "select", "address", "index", "old", "new", "value"};

  private Ops() {}

  /** Options. Only {@code symbolKeys}; default off. */
  public static final class Options {
    public final boolean symbolKeys;

    private Options(boolean symbolKeys) {
      this.symbolKeys = symbolKeys;
    }

    public static Options defaults() {
      return new Options(false);
    }

    public static Options of(boolean symbolKeys) {
      return new Options(symbolKeys);
    }
  }

  public static String compile(List<XaiopOp> ops) {
    return compile(ops, null);
  }

  public static String compile(List<XaiopOp> ops, Options options) {
    boolean symbolKeys = readSymbolKeys(options);
    if (ops == null) {
      throw new XaiopEncodeError("compileOps requires an array of operations");
    }
    List<String> lines = new ArrayList<>();
    for (XaiopOp op : ops) emitOp(lines, op, symbolKeys);
    return finish(lines);
  }

  public static String compileStatement(XaiopStatement statement) {
    return compileStatement(statement, null);
  }

  public static String compileStatement(XaiopStatement statement, Options options) {
    return compile(List.of(statementToOp(statement)), options);
  }

  public static String compileChanges(List<XaiopChange> events) {
    return compileChanges(events, null);
  }

  public static String compileChanges(List<XaiopChange> events, Options options) {
    if (events == null) {
      throw new XaiopEncodeError("compileChanges requires an array of changes");
    }
    List<XaiopOp> ops = new ArrayList<>(events.size());
    for (XaiopChange event : events) ops.add(changeToOp(event));
    return compile(ops, options);
  }

  /**
   * Dot-absolute encoding. Does not change {@link Encode#encode(Object)}. Root keys are walked in
   * insertion order. Each root scalar is {@code .} plus one content line. A nested object is
   * {@code .} then {@code @path}, then its scalar fields. An empty object is entered and has no
   * content lines. Arrays are opened with {@code >name-} because {@code @} does not create an
   * array. No {@code +}, {@code ~}, {@code ^}, {@code %}, or element addresses are emitted.
   */
  public static String encodeAbsolute(Object value) {
    return encodeAbsolute(value, null);
  }

  public static String encodeAbsolute(Object value, Options options) {
    boolean symbolKeys = readSymbolKeys(options);
    if (value == null) {
      throw new XaiopEncodeError("cannot encode null as a document root");
    }
    List<String> lines = new ArrayList<>();
    if (value instanceof List<?> list) {
      lines.add("-");
      emitJsonArray(lines, list, symbolKeys, new ArrayList<>());
      return finish(lines);
    }
    if (!(value instanceof Map<?, ?> map)) {
      throw new XaiopEncodeError(
          "object document root requires a plain object (or use an array root)", "$");
    }
    walkAbsolute(lines, castMap(map), new ArrayList<>(), symbolKeys, false);
    return finish(lines);
  }

  private static boolean readSymbolKeys(Options options) {
    return options != null && options.symbolKeys;
  }

  private static void emitOp(List<String> lines, XaiopOp op, boolean symbolKeys) {
    if (op == null) throw new XaiopEncodeError("operation must be an object");
    String kind = op.op;
    if (kind == null || !USED.containsKey(kind)) {
      throw new XaiopEncodeError("unknown operation: " + kind);
    }
    rejectUnused(op, kind);
    switch (kind) {
      case XaiopOpKind.APPEND -> emitAppend(lines, op, symbolKeys);
      case XaiopOpKind.INSERT_AT -> emitInsertAt(lines, op, symbolKeys);
      case XaiopOpKind.UPDATE -> emitUpdate(lines, op, symbolKeys);
      case XaiopOpKind.DELETE -> emitDelete(lines, op, symbolKeys);
      case XaiopOpKind.RENAME -> emitRename(lines, op, symbolKeys);
      case XaiopOpKind.MOVE -> emitTransfer(lines, op, symbolKeys, false);
      case XaiopOpKind.COPY -> emitTransfer(lines, op, symbolKeys, true);
      case XaiopOpKind.SELECT -> {
        // Reading emits no lines.
      }
      default -> throw new XaiopEncodeError("unknown operation: " + kind);
    }
  }

  private static void emitAppend(List<String> lines, XaiopOp op, boolean symbolKeys) {
    if (op.value == null) throw new XaiopEncodeError("append requires a value");
    pushNav(lines, op.path, symbolKeys);
    String kind = op.value.kind;
    String where = pathLabel(op.path);
    if ("scalar".equals(kind)) {
      String payload = scalarPayload(op.value.scalar, where);
      if (op.address != null) lines.add("'" + requireAddress(op.address) + " " + payload);
      else lines.add(Encoder.formatScalarElement(op.value.scalar.value(), where));
      return;
    }
    if ("array".equals(kind)) {
      if (op.address != null) {
        throw new XaiopEncodeError("element address is not valid on an appended array");
      }
      lines.add("-");
      emitElementArray(lines, op.value.array, symbolKeys, where);
      lines.add("<");
      return;
    }
    lines.add(op.address != null ? ">'" + requireAddress(op.address) : ">");
    emitElementFields(lines, op.value.object, symbolKeys, where);
  }

  /** {@code +n} inserts an empty object. A scalar or array payload is a compile error. */
  private static void emitInsertAt(List<String> lines, XaiopOp op, boolean symbolKeys) {
    if (op.index == null) throw new XaiopEncodeError("insert_at requires an index");
    String n = indexToken(op.index, "insert index");
    if (op.value != null) {
      String kind = op.value.kind;
      if ("scalar".equals(kind)) throw new XaiopEncodeError("+n does not produce a scalar");
      if ("array".equals(kind)) throw new XaiopEncodeError("+n does not produce an array");
    }
    pushNav(lines, op.path, symbolKeys);
    String line = "+" + n;
    if (op.address != null) line += "'" + requireAddress(op.address);
    lines.add(line);
    if (op.value != null) {
      emitElementFields(lines, op.value.object, symbolKeys, pathLabel(op.path));
    }
  }

  private static void emitUpdate(List<String> lines, XaiopOp op, boolean symbolKeys) {
    if (op.value == null) throw new XaiopEncodeError("update requires a value");
    if (!"object".equals(op.value.kind)) {
      throw new XaiopEncodeError("update writes object content lines");
    }
    pushNav(lines, op.path, symbolKeys);
    if (op.select != null) lines.add(encodeSelect(op.select, symbolKeys));
    emitElementFields(lines, op.value.object, symbolKeys, pathLabel(op.path));
  }

  /** With a select: locate, then bare {@code &}. Without one: {@code &path}, no leading {@code @}. */
  private static void emitDelete(List<String> lines, XaiopOp op, boolean symbolKeys) {
    if (op.select != null) {
      pushNav(lines, op.path, symbolKeys);
      lines.add(encodeSelect(op.select, symbolKeys));
      lines.add("&");
      return;
    }
    List<XaiopSegment> path = segmentsOf(op.path, "path");
    if (path.isEmpty()) throw new XaiopEncodeError("delete requires a path or a select");
    lines.add("&" + encodeSegments(path, symbolKeys));
  }

  /** Enter the object, then {@code %old>new}. Both sides are keys, not paths. */
  private static void emitRename(List<String> lines, XaiopOp op, boolean symbolKeys) {
    if (op.oldName == null || op.newName == null) {
      throw new XaiopEncodeError("rename requires old and new keys");
    }
    String where = pathLabel(op.path);
    Encoder.assertKey(op.oldName, where, symbolKeys);
    Encoder.assertKey(op.newName, where, symbolKeys);
    if (op.oldName.equals(op.newName)) {
      throw new XaiopEncodeError("rename target is the same label");
    }
    pushNav(lines, op.path, symbolKeys);
    lines.add(
        "%"
            + LabelEscape.encodeWireLabel(op.oldName, symbolKeys)
            + ">"
            + LabelEscape.encodeWireLabel(op.newName, symbolKeys));
  }

  /** One {@code ~src>>dst} or {@code ^src>>dst} line. No leading {@code @}. */
  private static void emitTransfer(List<String> lines, XaiopOp op, boolean symbolKeys, boolean copy) {
    String verb = copy ? "copy" : "move";
    List<XaiopSegment> src = segmentsOf(op.path, "path");
    List<XaiopSegment> dst = segmentsOf(op.to, "to");
    if (src.isEmpty() || dst.isEmpty()) {
      throw new XaiopEncodeError(verb + " requires path and to");
    }
    String head = copy ? "^" : "~";
    lines.add(head + encodeSegments(src, symbolKeys) + ">>" + encodeSegments(dst, symbolKeys));
  }

  private static void pushNav(List<String> lines, List<XaiopSegment> path, boolean symbolKeys) {
    List<XaiopSegment> segs = segmentsOf(path, "path");
    if (segs.isEmpty()) return;
    lines.add("@" + encodeSegments(segs, symbolKeys));
  }

  private static String encodeSelect(XaiopSelect select, boolean symbolKeys) {
    if (select == null) throw new XaiopEncodeError("select must be an object");
    return switch (select.kind == null ? "" : select.kind) {
      case "index" -> "?" + indexToken(select.index, "select index");
      case "range" -> {
        String start = indexToken(select.start, "select range start");
        String end = indexToken(select.end, "select range end");
        if (Long.parseLong(start) > Long.parseLong(end)) {
          throw new XaiopEncodeError("select range start is greater than end");
        }
        yield "?" + start + ".." + end;
      }
      case "last" -> "?-1";
      case "address" -> "?'" + requireAddress(select.address);
      case "field" -> {
        if (select.key == null) throw new XaiopEncodeError("select field requires a key");
        Encoder.assertKey(select.key, "select", symbolKeys);
        if (select.value == null) {
          throw new XaiopEncodeError("scalar slot must be null, boolean, number, or string", "select");
        }
        yield "?"
            + Encoder.formatContent(
                LabelEscape.encodeWireLabel(select.key, symbolKeys), select.value.value(), "select");
      }
      default -> throw new XaiopEncodeError("unknown select kind: " + select.kind);
    };
  }

  private static void emitElementFields(
      List<String> lines, List<XaiopElement.Field> fields, boolean symbolKeys, String path) {
    if (fields == null) {
      throw new XaiopEncodeError("object fields must be an ordered array", path);
    }
    for (XaiopElement.Field field : fields) {
      if (field == null || field.key == null) {
        throw new XaiopEncodeError("object field must be {key, value}", path);
      }
      String child = path == null || path.isEmpty() || "$".equals(path) ? field.key : path + "." + field.key;
      Encoder.assertKey(field.key, child, symbolKeys);
      writeKeyedElement(
          lines, LabelEscape.encodeWireLabel(field.key, symbolKeys), field.value, symbolKeys, child);
    }
  }

  private static void writeKeyedElement(
      List<String> lines, String wireKey, XaiopElement value, boolean symbolKeys, String path) {
    if (value == null) throw new XaiopEncodeError("value must be {scalar}, {object}, or {array}", path);
    if ("scalar".equals(value.kind)) {
      lines.add(Encoder.formatContent(wireKey, value.scalar.value(), path));
      return;
    }
    if ("array".equals(value.kind)) {
      lines.add(">" + wireKey + "-");
      emitElementArray(lines, value.array, symbolKeys, path);
      lines.add("<");
      return;
    }
    lines.add(">" + wireKey);
    emitElementFields(lines, value.object, symbolKeys, path);
    lines.add("<");
  }

  private static void emitElementArray(
      List<String> lines, List<XaiopElement> elements, boolean symbolKeys, String path) {
    if (elements == null) throw new XaiopEncodeError("array elements must be an array", path);
    for (int i = 0; i < elements.size(); i++) {
      XaiopElement el = elements.get(i);
      String child = path + "[" + i + "]";
      if (el == null) {
        throw new XaiopEncodeError("sparse arrays (undefined elements) are not encodable", child);
      }
      if ("scalar".equals(el.kind)) {
        lines.add(Encoder.formatScalarElement(el.scalar.value(), child));
        continue;
      }
      if ("array".equals(el.kind)) {
        lines.add("-");
        emitElementArray(lines, el.array, symbolKeys, child);
        lines.add("<");
        continue;
      }
      lines.add(">");
      emitElementFields(lines, el.object, symbolKeys, child);
      lines.add("<");
    }
  }

  private static void walkAbsolute(
      List<String> lines,
      Map<String, Object> obj,
      List<String> path,
      boolean symbolKeys,
      boolean inside) {
    boolean insideCursor = inside;
    for (Map.Entry<String, Object> entry : obj.entrySet()) {
      String key = entry.getKey();
      Object val = entry.getValue();
      List<String> childSegs = new ArrayList<>(path);
      childSegs.add(key);
      String childPath = Encode.formatJsonPath(new ArrayList<>(childSegs));
      Encoder.assertKey(key, childPath, symbolKeys);
      String wireKey = LabelEscape.encodeWireLabel(key, symbolKeys);

      if (isJsonScalar(val)) {
        if (!insideCursor) {
          lines.add(".");
          if (!path.isEmpty()) lines.add("@" + encodeAbsPath(path, symbolKeys));
        }
        lines.add(Encoder.formatContent(wireKey, val, childPath));
        insideCursor = !path.isEmpty();
        continue;
      }
      if (val instanceof Map<?, ?> nested) {
        lines.add(".");
        lines.add("@" + encodeAbsPath(childSegs, symbolKeys));
        walkAbsolute(lines, castMap(nested), childSegs, symbolKeys, true);
        insideCursor = false;
        continue;
      }
      if (val instanceof List<?> arr) {
        if (!insideCursor) {
          lines.add(".");
          if (!path.isEmpty()) lines.add("@" + encodeAbsPath(path, symbolKeys));
        }
        lines.add(">" + wireKey + "-");
        List<Object> segs = new ArrayList<>(childSegs);
        emitJsonArray(lines, arr, symbolKeys, segs);
        lines.add("<");
        insideCursor = !path.isEmpty();
        continue;
      }
      throw new XaiopEncodeError("unsupported value type: " + typeName(val), childPath);
    }
  }

  private static void emitJsonArray(
      List<String> lines, List<?> arr, boolean symbolKeys, List<Object> segs) {
    for (int i = 0; i < arr.size(); i++) {
      Object el = arr.get(i);
      List<Object> elSegs = new ArrayList<>(segs);
      elSegs.add(i);
      String elPath = Encode.formatJsonPath(elSegs);
      if (isJsonScalar(el)) {
        lines.add(Encoder.formatScalarElement(el, elPath));
        continue;
      }
      if (el instanceof List<?> nested) {
        lines.add("-");
        emitJsonArray(lines, nested, symbolKeys, elSegs);
        lines.add("<");
        continue;
      }
      if (el instanceof Map<?, ?> map) {
        lines.add(">");
        emitJsonFields(lines, castMap(map), symbolKeys, elSegs);
        lines.add("<");
        continue;
      }
      throw new XaiopEncodeError("unsupported value type: " + typeName(el), elPath);
    }
  }

  private static void emitJsonFields(
      List<String> lines, Map<String, Object> obj, boolean symbolKeys, List<Object> segs) {
    for (Map.Entry<String, Object> entry : obj.entrySet()) {
      String key = entry.getKey();
      Object val = entry.getValue();
      List<Object> childSegs = new ArrayList<>(segs);
      childSegs.add(key);
      String childPath = Encode.formatJsonPath(childSegs);
      Encoder.assertKey(key, childPath, symbolKeys);
      String wireKey = LabelEscape.encodeWireLabel(key, symbolKeys);
      if (isJsonScalar(val)) {
        lines.add(Encoder.formatContent(wireKey, val, childPath));
        continue;
      }
      if (val instanceof List<?> arr) {
        lines.add(">" + wireKey + "-");
        emitJsonArray(lines, arr, symbolKeys, childSegs);
        lines.add("<");
        continue;
      }
      if (val instanceof Map<?, ?> nested) {
        lines.add(">" + wireKey);
        emitJsonFields(lines, castMap(nested), symbolKeys, childSegs);
        lines.add("<");
        continue;
      }
      throw new XaiopEncodeError("unsupported value type: " + typeName(val), childPath);
    }
  }

  private static String encodeSegments(List<XaiopSegment> segments, boolean symbolKeys) {
    StringBuilder out = new StringBuilder();
    for (int i = 0; i < segments.size(); i++) {
      if (i > 0) out.append('>');
      out.append(encodeSegment(segments.get(i), symbolKeys, "path[" + i + "]"));
    }
    return out.toString();
  }

  private static String encodeAbsPath(List<String> keys, boolean symbolKeys) {
    StringBuilder out = new StringBuilder();
    for (int i = 0; i < keys.size(); i++) {
      if (i > 0) out.append('>');
      out.append(LabelEscape.encodeWireLabel(keys.get(i), symbolKeys));
    }
    return out.toString();
  }

  private static String encodeSegment(XaiopSegment seg, boolean symbolKeys, String where) {
    if (seg == null) throw new XaiopEncodeError("path segment must be an object", where);
    if ("key".equals(seg.kind)) {
      Encoder.assertKey(seg.key, where, symbolKeys);
      return LabelEscape.encodeWireLabel(seg.key, symbolKeys);
    }
    if ("index".equals(seg.kind)) return "?" + indexToken(seg.index, "path index");
    if ("address".equals(seg.kind)) return "'" + requireAddress(seg.address);
    throw new XaiopEncodeError("unknown path segment kind: " + seg.kind, where);
  }

  private static String scalarPayload(JsonSlot slot, String path) {
    if (slot == null) {
      throw new XaiopEncodeError("scalar slot must be null, boolean, number, or string", path);
    }
    String line = Encoder.formatScalarElement(slot.value(), path);
    return line.substring(1);
  }

  private static String indexToken(Object n, String what) {
    if (!(n instanceof Number num) || !isSafeIndex(num)) {
      throw new XaiopEncodeError(what + " must be a non-negative integer");
    }
    double d = num.doubleValue();
    return Long.toString((long) d);
  }

  private static boolean isSafeIndex(Number n) {
    if (n instanceof Double || n instanceof Float) {
      double d = n.doubleValue();
      return Double.isFinite(d) && d >= 0 && d <= 9007199254740991L && d == Math.rint(d);
    }
    if (n instanceof Integer || n instanceof Long || n instanceof Short || n instanceof Byte) {
      return n.longValue() >= 0;
    }
    double d = n.doubleValue();
    return Double.isFinite(d) && d >= 0 && d <= 9007199254740991L && d == Math.rint(d)
        && d == n.longValue();
  }

  private static String requireAddress(String addr) {
    if (!isValidAddress(addr)) {
      throw new XaiopEncodeError("invalid element address: " + Json.stringify(addr));
    }
    return addr;
  }

  static boolean isValidAddress(String addr) {
    if (addr == null || addr.isEmpty()) return false;
    int last = 0;
    for (int i = 0; i < addr.length(); ) {
      int cp = addr.codePointAt(i);
      if (cp <= 0x20 || isAddrForbidden(cp)) return false;
      last = cp;
      i += Character.charCount(cp);
    }
    return last != '-';
  }

  private static boolean isAddrForbidden(int cp) {
    return cp == '>'
        || cp == '<'
        || cp == '='
        || cp == '!'
        || cp == '&'
        || cp == ':'
        || cp == '\''
        || cp == '?'
        || cp == '#'
        || cp == '@'
        || cp == '%'
        || cp == '+'
        || cp == '~'
        || cp == '^'
        || cp == '.';
  }

  private static List<XaiopSegment> segmentsOf(List<XaiopSegment> path, String label) {
    if (path == null) return List.of();
    return path;
  }

  private static String pathLabel(List<XaiopSegment> path) {
    if (path == null || path.isEmpty()) return "$";
    List<Object> segs = new ArrayList<>();
    for (XaiopSegment seg : path) {
      if (seg == null) return "$";
      if ("key".equals(seg.kind)) segs.add(seg.key);
      else if ("index".equals(seg.kind)) segs.add(seg.index);
      else if ("address".equals(seg.kind)) segs.add("'" + seg.address);
    }
    return Encode.formatJsonPath(segs);
  }

  private static void rejectUnused(XaiopOp op, String kind) {
    Set<String> used = USED.get(kind);
    for (String key : SHAPE_KEYS) {
      if (shapePresent(op, key) && !used.contains(key)) {
        throw new XaiopEncodeError(kind + " does not use " + key);
      }
    }
  }

  private static boolean shapePresent(XaiopOp op, String key) {
    return switch (key) {
      case "path" -> op.path != null;
      case "to" -> op.to != null;
      case "select" -> op.select != null;
      case "address" -> op.address != null;
      case "index" -> op.index != null;
      case "old" -> op.oldName != null;
      case "new" -> op.newName != null;
      case "value" -> op.value != null;
      default -> false;
    };
  }

  private static XaiopOp statementToOp(XaiopStatement statement) {
    if (statement == null) throw new XaiopEncodeError("statement must be an object");
    String op = STATEMENT_OP.get(statement.verb);
    if (op == null) throw new XaiopEncodeError("unknown statement verb: " + statement.verb);
    return copyShape(op, statement.path, statement.to, statement.select, statement.address,
        statement.index, statement.oldName, statement.newName, statement.value);
  }

  private static XaiopOp changeToOp(XaiopChange event) {
    if (event == null) throw new XaiopEncodeError("change must be an object");
    String op = CHANGE_OP.get(event.verb);
    if (op == null) throw new XaiopEncodeError("unknown change verb: " + event.verb);
    return copyShape(op, event.path, event.to, event.select, event.address, event.index,
        event.oldName, event.newName, event.value);
  }

  private static XaiopOp copyShape(
      String op,
      List<XaiopSegment> path,
      List<XaiopSegment> to,
      XaiopSelect select,
      String address,
      Integer index,
      String oldName,
      String newName,
      XaiopElement value) {
    return new XaiopOp(op, path, to, select, address, index, oldName, newName, value);
  }

  private static String finish(List<String> lines) {
    if (lines.isEmpty()) return "";
    return String.join("\n", lines) + "\n";
  }

  private static boolean isJsonScalar(Object value) {
    return value == null
        || value instanceof Boolean
        || value instanceof Number
        || value instanceof String;
  }

  @SuppressWarnings("unchecked")
  private static Map<String, Object> castMap(Map<?, ?> map) {
    if (map instanceof LinkedHashMap<?, ?>) {
      return (Map<String, Object>) map;
    }
    LinkedHashMap<String, Object> out = new LinkedHashMap<>();
    for (Map.Entry<?, ?> e : map.entrySet()) out.put(String.valueOf(e.getKey()), e.getValue());
    return out;
  }

  private static String typeName(Object v) {
    if (v == null) return "null";
    if (v instanceof List<?>) return "array";
    if (v instanceof Map<?, ?>) return "object";
    return v.getClass().getSimpleName();
  }
}
