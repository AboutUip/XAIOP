package io.xaiop;

import io.xaiop.internal.LabelEscape;
import io.xaiop.internal.Parser;
import io.xaiop.stream.LineIntercept;

import java.nio.ByteBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CodingErrorAction;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Set;
import java.util.function.BiConsumer;
import java.util.function.Consumer;
import java.util.function.Function;

/**
 * Byte-level consumer. The sealed wire is unchanged.
 *
 * <p>Structure lines commit at the physical newline. Content bytes after the first colon are
 * delivered before that newline; typing still waits for the newline.
 *
 * <p>{@code walk} keeps a key stack and rejects address operators ({@code = @ ! ? &}).
 * {@code addressable} feeds each finished line to {@link Parse.LiveXaiopParser}.
 */
public final class XaiopByteParser {
  public static final String WALK = "walk";
  public static final String ADDRESSABLE = "addressable";

  /** {@code null} keeps, {@link Decide#DROP} drops, a {@link String} rewrites. */
  public static final class Decide {
    public static final Object DROP = new Object();
    static final Object STRUCTURE = new Object();
    static final Object GUESS = new Object();

    private Decide() {}

    public static Object structure(Map<String, Object> ctx) {
      if (ctx == null || !"error".equals(ctx.get("when"))) return null;
      return STRUCTURE;
    }

    public static Object guess(Map<String, Object> ctx) {
      if (ctx == null || !"error".equals(ctx.get("when"))) return null;
      return GUESS;
    }
  }

  private static final Set<Integer> ADDRESS =
      Set.of((int) '=', (int) '@', (int) '!', (int) '?', (int) '&');

  private final String mode;
  private final boolean symbolKeys;
  private final boolean demuxControl;
  private String recover;
  private final List<Map<String, Object>> events = new ArrayList<>();
  private int completed;
  private boolean failed;
  private boolean finished;
  private String state = "line";
  private final StringBuilder lineBuf = new StringBuilder();
  private final StringBuilder pending = new StringBuilder();
  private boolean holdSlash;
  private boolean skipLf;
  private boolean pendingEmpty;
  private int skipDepth;
  private boolean poison;
  private List<List<Object>> openPaths;
  private String openKey;
  private boolean expectBody;
  private String controlHeader;
  private byte[] partial = new byte[16];
  private int partialLen;
  private final CharsetDecoder utf8Decoder =
      StandardCharsets.UTF_8
          .newDecoder()
          .onMalformedInput(CodingErrorAction.REPORT)
          .onUnmappableCharacter(CodingErrorAction.REPORT);
  private byte[] bom = new byte[3];
  private int bomLen;
  private boolean bomDone;
  private final Walk walk;
  private final Parse.LiveXaiopParser live;
  private final List<Function<Map<String, Object>, Object>> deciders = new ArrayList<>();
  private final List<String> textPieces = new ArrayList<>();
  private boolean textTouched;
  private final List<String> wireOut = new ArrayList<>();
  private boolean retainWire;
  private boolean skipRest;
  private boolean inDecide;
  private boolean keepEvents;
  private List<List<Object>> watches;
  private boolean forceAll;
  private int omitDepth;
  private boolean openSilent;
  private int lineLen;
  private int treeLen;
  private int lineLimit;
  private int treeLimit;
  private final List<Consumer<Map<String, Object>>> limitHooks = new ArrayList<>();
  private final Map<String, Integer> treeAt = new java.util.HashMap<>();
  private boolean lineArmed = true;
  private boolean treeArmed = true;
  private boolean inLimit;
  private List<List<Object>> noticePaths = List.of();

  public XaiopByteParser() {
    this(WALK, false, false);
  }

  public XaiopByteParser(String mode, boolean symbolKeys, boolean demuxControl) {
    this(mode, symbolKeys, demuxControl, "off");
  }

  public XaiopByteParser(String mode, boolean symbolKeys, boolean demuxControl, String recover) {
    this.mode = ADDRESSABLE.equals(mode) ? ADDRESSABLE : WALK;
    this.symbolKeys = symbolKeys;
    this.demuxControl = demuxControl;
    this.recover = "structure".equals(recover) || "guess".equals(recover) ? recover : "off";
    if ("guess".equals(this.recover)) {
      utf8Decoder
          .onMalformedInput(CodingErrorAction.REPLACE)
          .onUnmappableCharacter(CodingErrorAction.REPLACE);
    }
    this.walk = new Walk(symbolKeys);
    this.live =
        ADDRESSABLE.equals(this.mode)
            ? new Parse.LiveXaiopParser(ParseOptions.of(false, symbolKeys))
            : null;
  }

  public XaiopByteParser onDecide(Function<Map<String, Object>, Object> fn) {
    if (fn == null) throw new IllegalArgumentException("onDecide requires a function");
    deciders.add(fn);
    return this;
  }

  public XaiopByteParser clearDecide() {
    deciders.clear();
    return this;
  }

  public XaiopByteParser retainWire() {
    retainWire = true;
    return this;
  }

  /** Keep the event log after each push. The default drops the batch once it is returned. */
  public XaiopByteParser retainEvents() {
    keepEvents = true;
    return this;
  }

  public XaiopByteParser watch(List<Object> path) {
    if (forceAll) return this;
    if (path == null) throw new IllegalArgumentException("watch path must be a segment list");
    if (watches == null) watches = new ArrayList<>();
    watches.add(new ArrayList<>(path));
    return this;
  }

  public XaiopByteParser lineLimit(int limit) {
    lineLimit = limit > 0 ? limit : 0;
    noteLimit("line");
    return this;
  }

  public XaiopByteParser treeLimit(int limit) {
    treeLimit = limit > 0 ? limit : 0;
    noteLimit("tree");
    return this;
  }

  public XaiopByteParser onLimit(Consumer<Map<String, Object>> fn) {
    if (fn == null) throw new IllegalArgumentException("onLimit requires a function");
    limitHooks.add(fn);
    noteLimit("line");
    noteLimit("tree");
    return this;
  }

  public XaiopByteParser clearLimit() {
    lineLimit = 0;
    treeLimit = 0;
    limitHooks.clear();
    lineArmed = true;
    treeArmed = true;
    return this;
  }

  private void growLine(int n) {
    if (n <= 0) return;
    lineLen += n;
    noteLimit("line");
  }

  private static int contentChars(Object value, String raw) {
    if (value instanceof String s) return s.length();
    return raw.length();
  }

  private void accountTree(List<Object> path, int size) {
    if (live == null) return;
    if (path != null) {
      String id = path.toString();
      int prev = treeAt.getOrDefault(id, 0);
      treeAt.put(id, size);
      treeLen += size - prev;
      noticePaths = List.of(new ArrayList<>(path));
    } else {
      treeLen += size;
      noticePaths = cursorPaths();
    }
    noteLimit("tree");
  }

  private List<List<Object>> cursorPaths() {
    if (live != null) {
      List<List<Object>> out = new ArrayList<>();
      for (Parser.CursorInfo info : live.cursorInfos()) out.add(new ArrayList<>(info.path));
      return out;
    }
    return List.of(walk.path());
  }

  private void noteLimit(String kind) {
    if (inLimit) return;
    int limit = "line".equals(kind) ? lineLimit : treeLimit;
    int length = "line".equals(kind) ? lineLen : treeLen;
    if (limit <= 0 || limitHooks.isEmpty()) return;
    if (length < limit) {
      if ("line".equals(kind)) lineArmed = true;
      else treeArmed = true;
      return;
    }
    boolean armed = "line".equals(kind) ? lineArmed : treeArmed;
    if (!armed) return;
    if ("line".equals(kind)) lineArmed = false;
    else treeArmed = false;
    List<List<Object>> paths =
        "line".equals(kind)
            ? (openPaths == null ? cursorPaths() : copyPaths(openPaths))
            : copyPaths(noticePaths);
    Map<String, Object> notice = new LinkedHashMap<>();
    notice.put("kind", kind);
    notice.put("length", length);
    notice.put("limit", limit);
    notice.put("paths", paths);
    inLimit = true;
    try {
      for (Consumer<Map<String, Object>> fn : new ArrayList<>(limitHooks)) fn.accept(notice);
    } finally {
      inLimit = false;
      int now = "line".equals(kind) ? lineLen : treeLen;
      int lim = "line".equals(kind) ? lineLimit : treeLimit;
      if (now < lim) {
        if ("line".equals(kind)) lineArmed = true;
        else treeArmed = true;
      }
    }
  }

  public XaiopByteParser watchAll() {
    forceAll = true;
    watches = null;
    omitDepth = 0;
    return this;
  }

  public String takeWire() {
    if (wireOut.isEmpty()) return "";
    String out = String.join("\n", wireOut) + "\n";
    wireOut.clear();
    return out;
  }

  public List<Map<String, Object>> push(String chunk) {
    return push(chunk.getBytes(StandardCharsets.UTF_8));
  }

  public List<Map<String, Object>> push(byte[] chunk) {
    guard();
    int start = events.size();
    try {
      ingest(chunk, false);
      flushText();
      return batch(start);
    } catch (RuntimeException err) {
      batch(start);
      throw err;
    }
  }

  private List<Map<String, Object>> batch(int start) {
    List<Map<String, Object>> out = new ArrayList<>(events.subList(start, events.size()));
    if (!keepEvents) events.subList(start, events.size()).clear();
    return out;
  }

  public List<Map<String, Object>> finish() {
    guard();
    int start = events.size();
    try {
      return finishFrom(start);
    } catch (RuntimeException err) {
      batch(start);
      throw err;
    }
  }

  private List<Map<String, Object>> finishFrom(int start) {
    ingest(new byte[0], true);
    if (holdSlash) {
      if ("off".equals(recover)) {
        flushText();
        fail("syntax", "incomplete Content escape (trailing backslash)");
      }
      holdSlash = false;
    }
    if (!"line".equals(state)) endLine();
    else if (expectBody) {
      emit(control(controlHeader, ""));
      expectBody = false;
      controlHeader = null;
      completed++;
    }
    pendingEmpty = false;
    flushText();
    finished = true;
    return batch(start);
  }

  public Object value() {
    if (live == null) {
      throw new XaiopByteError("walk mode does not materialize a tree", "no-tree", null);
    }
    return live.value();
  }

  public List<Map<String, Object>> events() {
    return events;
  }

  private void guard() {
    if (failed) {
      throw new XaiopByteError("byte parser is closed after an error", "closed", completed + 1);
    }
    if (finished) {
      throw new XaiopByteError("byte parser is finished", "closed", completed + 1);
    }
  }

  private void ingest(byte[] data, boolean end) {
    if (!bomDone) {
      data = consumeBom(data, end);
      if (!bomDone) return;
    }
    String text = utf8(data, end);
    if (!text.isEmpty()) scan(text);
  }

  private void scan(String text) {
    int n = text.length();
    int i = 0;
    while (i < n) {
      if (skipLf) {
        skipLf = false;
        if (text.charAt(i) == '\n') {
          i++;
          continue;
        }
      }
      if (skipRest) {
        i = burnLine(text, i);
        continue;
      }
      if (holdSlash || "line".equals(state)) {
        i = one(text, i);
        continue;
      }
      if ("gap".equals(state)) {
        i = scanGap(text, i);
        continue;
      }
      i = scanRun(text, i, "value".equals(state), "key".equals(state));
    }
  }

  private int one(String text, int i) {
    int cp = text.codePointAt(i);
    character(cp);
    return i + Character.charCount(cp);
  }

  /**
   * One forward pass to the next newline, carriage return, or value/key stop.
   * Do not search again from here to the line break: a backslash on a long
   * Content line would rescan the tail once per escape.
   */
  private int scanRun(String text, int i, boolean isValue, boolean stopColon) {
    int n = text.length();
    int end = i;
    while (end < n) {
      char c = text.charAt(end);
      if (c == '\n' || c == '\r' || (isValue && c == '\\') || (stopColon && c == ':')) break;
      end++;
    }
    if (end > i) {
      if (isValue) {
        lineBuf.append(text, i, end);
        pending.append(text, i, end);
        growLine(end - i);
      } else {
        lineBuf.append(text, i, end);
      }
    }
    return end < n ? one(text, end) : end;
  }

  private int scanGap(String text, int i) {
    int n = text.length();
    int start = i;
    while (i < n && text.charAt(i) == ' ') i++;
    if (i > start) lineBuf.append(text, start, i);
    if (i >= n) return i;
    char c = text.charAt(i);
    if (c == '\n' || c == '\r') return one(text, i);
    state = "value";
    return scanRun(text, i, true, false);
  }

  private byte[] consumeBom(byte[] data, boolean end) {
    byte[] all = new byte[bomLen + data.length];
    System.arraycopy(bom, 0, all, 0, bomLen);
    System.arraycopy(data, 0, all, bomLen, data.length);
    bomLen = 0;
    boolean prefix = all.length <= 3;
    if (prefix) {
      byte[] sig = {(byte) 0xef, (byte) 0xbb, (byte) 0xbf};
      for (int i = 0; i < all.length; i++) {
        if (all[i] != sig[i]) {
          prefix = false;
          break;
        }
      }
    }
    if (prefix && all.length < 3 && !end) {
      System.arraycopy(all, 0, bom, 0, all.length);
      bomLen = all.length;
      return new byte[0];
    }
    bomDone = true;
    int start =
        all.length >= 3 && (all[0] & 0xff) == 0xef && (all[1] & 0xff) == 0xbb && (all[2] & 0xff) == 0xbf
            ? 3
            : 0;
    byte[] rest = new byte[all.length - start];
    System.arraycopy(all, start, rest, 0, rest.length);
    return rest;
  }

  private String utf8(byte[] data, boolean end) {
    if (partialLen > 0) {
      byte[] merged = new byte[partialLen + data.length];
      System.arraycopy(partial, 0, merged, 0, partialLen);
      System.arraycopy(data, 0, merged, partialLen, data.length);
      data = merged;
      partialLen = 0;
    }
    if (data.length == 0) return "";
    int cut = end ? data.length : completeUtf8Prefix(data);
    if (cut < data.length) {
      int tail = data.length - cut;
      ensurePartial(tail);
      System.arraycopy(data, cut, partial, 0, tail);
      partialLen = tail;
      if (cut == 0) return "";
    }
    try {
      utf8Decoder.reset();
      return utf8Decoder.decode(ByteBuffer.wrap(data, 0, cut)).toString();
    } catch (CharacterCodingException ex) {
      boolean truncated = end && completeUtf8Prefix(data) < data.length;
      fail("utf8", truncated ? "truncated UTF-8" : "invalid UTF-8");
      return "";
    }
  }

  private static int completeUtf8Prefix(byte[] data) {
    int n = data.length;
    int i = n - 1;
    int cont = 0;
    while (i >= 0 && cont < 3 && (data[i] & 0xc0) == 0x80) {
      cont++;
      i--;
    }
    if (i < 0) return n;
    int lead = data[i] & 0xff;
    int need = 1;
    if ((lead & 0xe0) == 0xc0) need = 2;
    else if ((lead & 0xf0) == 0xe0) need = 3;
    else if ((lead & 0xf8) == 0xf0) need = 4;
    else return n;
    return n - i < need ? i : n;
  }

  private void ensurePartial(int n) {
    if (partial.length >= n) return;
    byte[] next = new byte[Math.max(n, partial.length * 2)];
    System.arraycopy(partial, 0, next, 0, partialLen);
    partial = next;
  }

  private void character(int cp) {
    if (skipLf) {
      skipLf = false;
      if (cp == '\n') return;
    }
    boolean eol = cp == '\n' || cp == '\r';
    if ("line".equals(state)) {
      if (eol) {
        if (cp == '\r') skipLf = true;
        pendingEmpty = true;
        return;
      }
      if (pendingEmpty) {
        if (skipDepth > 0) pendingEmpty = false;
        else if ("off".equals(recover)) {
          pendingEmpty = false;
          fail("syntax", "empty line is a Content syntax error");
        }
        else {
          pendingEmpty = false;
          note("drop");
          completed++;
        }
      }
      if (WALK.equals(mode) && ADDRESS.contains(cp) && "off".equals(recover)) {
        lineBuf.setLength(0);
        lineBuf.appendCodePoint(cp);
        if (fail("address-operator", "walk mode rejects " + new String(Character.toChars(cp)))) return;
      }
      lineBuf.setLength(0);
      lineBuf.appendCodePoint(cp);
      if (cp == ':') {
        openContent();
        state = "gap";
        return;
      }
      if (deferredOpHead(cp)) {
        // Same key/colon scan as 0.7 so `+2:x` and `'k:v` stay content events.
        state = "key";
        return;
      }
      state = lineStartByte(cp) ? "struct" : "key";
      return;
    }
    if (eol) {
      if (cp == '\r') skipLf = true;
      endLine();
      return;
    }
    if ("struct".equals(state)) {
      lineBuf.appendCodePoint(cp);
      return;
    }
    if ("key".equals(state)) {
      if (cp == ':') {
        lineBuf.appendCodePoint(cp);
        openContent();
        state = "gap";
        return;
      }
      lineBuf.appendCodePoint(cp);
      return;
    }
    if ("gap".equals(state)) {
      if (cp == ' ') {
        lineBuf.appendCodePoint(cp);
        return;
      }
      state = "value";
      valueChar(cp);
      return;
    }
    valueChar(cp);
  }

  private static boolean operatorHead(int cp) {
    return cp == '>'
        || cp == '<'
        || cp == '='
        || cp == '!'
        || cp == '&'
        || cp == '#'
        || cp == '.'
        || cp == '-'
        || cp == '@'
        || cp == '?';
  }

  /** `+ ~ ^ % '` join the line-start set. A colon on that line is still content. */
  private static boolean deferredOpHead(int cp) {
    return cp == '+' || cp == '~' || cp == '^' || cp == '%' || cp == '\'';
  }

  private static boolean lineStartByte(int cp) {
    return operatorHead(cp) || deferredOpHead(cp);
  }

  private void openContent() {
    if (skipDepth > 0) return;
    String raw = lineBuf.toString();
    int colon = raw.lastIndexOf(':');
    String key = LabelEscape.decodeWireLabel(raw.substring(0, colon), symbolKeys);
    List<Parser.CursorInfo> infos =
        live != null ? live.cursorInfos() : walk.infos();
    if (key.isEmpty()) {
      for (Parser.CursorInfo info : infos) {
        if (!"array".equals(info.kind)) {
          if ("structure".equals(recover)) {
            poison = true;
            return;
          }
          if (!"guess".equals(recover)) {
            if (fail("syntax", ":value scalar Content is only valid at array level")) return;
          }
        }
      }
    }
    List<List<Object>> paths = new ArrayList<>();
    for (Parser.CursorInfo info : infos) {
      List<Object> path = new ArrayList<>(info.path);
      if ("array".equals(info.kind)) {
        path.add(info.length);
        if (!key.isEmpty()) path.add(key);
      } else {
        path.add(key);
      }
      paths.add(path);
    }
    openKey = key;
    openPaths = paths;
    openSilent = watching() && (omitDepth > 0 || !keepsAny(paths));
    pending.setLength(0);
    holdSlash = false;
    if (openSilent) return;
    Map<String, Object> ev = new LinkedHashMap<>();
    ev.put("type", "content-open");
    ev.put("key", key);
    ev.put("paths", paths);
    emit(ev);
  }

  private void valueChar(int cp) {
    if (holdSlash) {
      holdSlash = false;
      lineBuf.appendCodePoint(cp);
      if (cp == 'n') {
        pending.append('\n');
        growLine(1);
      } else if (cp == 'r') {
        pending.append('\r');
        growLine(1);
      } else if (cp == '\\') {
        pending.append('\\');
        growLine(1);
      } else if ("off".equals(recover)) {
        flushText();
        if (fail("syntax", "unknown Content escape \\" + new String(Character.toChars(cp)), lineBuf.toString(), openKey, openPaths, true)) return;
      } else {
        pending.appendCodePoint(cp);
        growLine(Character.charCount(cp));
      }
      return;
    }
    if (cp == '\\') {
      holdSlash = true;
      lineBuf.appendCodePoint(cp);
      return;
    }
    lineBuf.appendCodePoint(cp);
    pending.appendCodePoint(cp);
    growLine(Character.charCount(cp));
  }

  private void flushText() {
    if (openKey == null || pending.length() == 0) return;
    if (openSilent) {
      pending.setLength(0);
      return;
    }
    String text = pending.toString();
    pending.setLength(0);
    if (!deciders.isEmpty()) {
      Map<String, Object> ctx = new LinkedHashMap<>();
      ctx.put("when", "text");
      ctx.put("key", openKey);
      ctx.put("paths", copyPaths(openPaths));
      ctx.put("text", text);
      Object verdict = callDecide(ctx);
      if (verdict == Decide.DROP) {
        textTouched = true;
        textPieces.add(null);
        return;
      }
      if (verdict instanceof String && !verdict.equals(text)) {
        text = (String) verdict;
        textTouched = true;
      }
      textPieces.add(text);
    }
    if (text != null && !text.isEmpty()) {
      Map<String, Object> ev = new LinkedHashMap<>();
      ev.put("type", "content-text");
      ev.put("key", openKey);
      ev.put("paths", openPaths);
      ev.put("text", text);
      emit(ev);
    }
  }

  private void endLine() {
    if (holdSlash) {
      if ("off".equals(recover)) {
        flushText();
        if (fail("syntax", "incomplete Content escape (trailing backslash)")) return;
      }
      holdSlash = false;
    }
    flushText();
    lineLen = 0;
    lineArmed = true;
    String line = lineBuf.toString();
    lineBuf.setLength(0);
    String key = openKey;
    List<List<Object>> paths = openPaths;
    openKey = null;
    openPaths = null;
    openSilent = false;
    pending.setLength(0);
    state = "line";
    if (!deciders.isEmpty() && skipDepth == 0 && !poison) {
      Map<String, Object> ctx = new LinkedHashMap<>();
      ctx.put("when", "line");
      ctx.put("raw", line);
      ctx.put("view", LineIntercept.classifyLine(line));
      Object verdict = callDecide(ctx);
      if (verdict == Decide.DROP) {
        cancel(key, paths);
        clearText();
        completed++;
        return;
      }
      if (verdict instanceof String) {
        line = (String) verdict;
        clearText();
        if (!(key != null && isContentLine(line))) {
          cancel(key, paths);
          key = null;
          paths = null;
        }
      }
    }
    if (skipDepth > 0) {
      skipLine(line, key, paths);
      return;
    }
    if (poison) {
      poison = false;
      cancel(key, paths);
      note("drop");
      completed++;
      return;
    }
    try {
      drive(line, key, paths);
    } catch (XaiopByteError err) {
      clearText();
      if (!deciders.isEmpty() && offer(err.code, stripMessage(err.getMessage()), line, key, paths, false)) {
        return;
      }
      if (!"off".equals(recover)) {
        onLineError(line, key, paths, err.getMessage(), err.code);
        return;
      }
      if (!failed) {
        failed = true;
        Map<String, Object> ev = new LinkedHashMap<>();
        ev.put("type", "error");
        ev.put("code", err.code);
        ev.put("line", err.line);
        events.add(ev);
      }
      throw err;
    } catch (XaiopSyntaxError err) {
      clearText();
      String message = stripMessage(err.getMessage());
      if (!deciders.isEmpty() && offer("syntax", message, line, key, paths, false)) return;
      if (!"off".equals(recover)) {
        onLineError(line, key, paths, message, "syntax");
        return;
      }
      fail("syntax", message);
    }
  }

  private void drive(String line, String key, List<List<Object>> paths) {
    int lineNo = completed + 1;
    if (expectBody) {
      remember(line);
      emit(control(controlHeader, line));
      expectBody = false;
      controlHeader = null;
      completed++;
      return;
    }
    if (line.isEmpty()) {
      if ("off".equals(recover)) fail("syntax", "empty line is a Content syntax error");
      note("drop");
      completed++;
      return;
    }
    if (demuxControl && line.length() >= 2 && line.charAt(0) == '#' && line.charAt(1) == '!') {
      remember(line);
      expectBody = true;
      controlHeader = line;
      completed++;
      return;
    }
    boolean content = key != null || isContentLine(line);
    if (content) {
      int colon = line.indexOf(':');
      String rawValue = colon < 0 ? "" : line.substring(colon + 1);
      String useKey = key != null ? key : LabelEscape.decodeWireLabel(line.substring(0, colon), symbolKeys);
      Object value = Parser.parseValue(rawValue, lineNo);
      String feed = line;
      if (textTouched) {
        StringBuilder decoded = new StringBuilder();
        for (String part : textPieces) if (part != null) decoded.append(part);
        String escaped = escapeContent(decoded.toString());
        value = Parser.parseValue(escaped, lineNo);
        String head = colon < 0 ? (useKey.isEmpty() ? ":" : useKey + ":") : line.substring(0, colon + 1);
        feed = head + escaped;
      }
      clearText();
      List<List<Object>> usePaths = key != null ? paths : pathsFor(useKey);
      if (watching() && !contentWatched(usePaths, line)) {
        walk.applyContent(useKey, lineNo);
        completed++;
        return;
      }
      if (live != null) {
        if (watching()) walk.applyContent(useKey, lineNo);
        live.feedLine(feed);
        accountTree(usePaths.isEmpty() ? null : usePaths.get(0), contentChars(value, rawValue) + useKey.length());
      } else walk.applyContent(useKey, lineNo);
      if (key == null) {
        Map<String, Object> openEv = new LinkedHashMap<>();
        openEv.put("type", "content-open");
        openEv.put("key", useKey);
        openEv.put("paths", usePaths);
        emit(openEv);
        String text = displayText(rawValue);
        if (!text.isEmpty()) {
          Map<String, Object> textEv = new LinkedHashMap<>();
          textEv.put("type", "content-text");
          textEv.put("key", useKey);
          textEv.put("paths", usePaths);
          textEv.put("text", text);
          emit(textEv);
        }
      }
      Map<String, Object> ev = new LinkedHashMap<>();
      ev.put("type", "content-commit");
      ev.put("key", useKey);
      ev.put("paths", usePaths);
      ev.put("value", value);
      emit(ev);
      remember(feed);
      completed++;
      return;
    }
    clearText();
    if (watching() && !structureWatched(line, lineNo)) {
      completed++;
      return;
    }
    if (live != null) {
      if (watching()) walk.applyStructure(line, lineNo);
      live.feedLine(line);
      if (!".".equals(line)) accountTree(null, line.length());
    } else walk.applyStructure(line, lineNo);
    emitStructure(line);
    remember(line);
    completed++;
  }

  private void emitStructure(String line) {
    LineIntercept.LineView view = LineIntercept.classifyLine(line);
    List<List<Object>> cursors = new ArrayList<>();
    if (live != null) {
      for (Parser.CursorInfo info : live.cursorInfos()) cursors.add(new ArrayList<>(info.path));
    } else {
      cursors.add(walk.path());
    }
    Map<String, Object> ev = new LinkedHashMap<>();
    ev.put("type", "structure");
    ev.put("kind", view.kind());
    ev.put("raw", line);
    ev.put("name", view.name());
    ev.put("arg", view.path());
    ev.put("annotation", view.annotationText());
    ev.put("cursors", cursors);
    emit(ev);
  }

  private List<List<Object>> pathsFor(String key) {
    List<Parser.CursorInfo> infos = live != null ? live.cursorInfos() : walk.infos();
    List<List<Object>> paths = new ArrayList<>();
    for (Parser.CursorInfo info : infos) {
      List<Object> path = new ArrayList<>(info.path);
      if ("array".equals(info.kind)) {
        path.add(info.length);
        if (!key.isEmpty()) path.add(key);
      } else {
        path.add(key);
      }
      paths.add(path);
    }
    return paths;
  }

  private CursorSample cursorSample() {
    List<Parser.CursorInfo> infos = live != null ? live.cursorInfos() : walk.infos();
    CursorSample sample = new CursorSample();
    if (infos.isEmpty()) {
      sample.kind = "none";
      sample.length = -1;
    } else {
      sample.kind = infos.get(0).kind;
      sample.length = infos.get(0).length;
    }
    sample.broadcast = infos.size() > 1;
    return sample;
  }

  private void skipLine(String line, String key, List<List<Object>> paths) {
    cancel(key, paths);
    String shape = lineShape(line);
    if ("phase".equals(shape)) {
      skipDepth = 0;
      drive(line, null, null);
      return;
    }
    if ("enter".equals(shape)) skipDepth++;
    else if ("exit".equals(shape)) skipDepth--;
    if (skipDepth < 0) skipDepth = 0;
    completed++;
  }

  private void onLineError(
      String line, String key, List<List<Object>> paths, String message, String code) {
    cancel(key, paths);
    if ("structure".equals(recover)) {
      String shape = lineShape(line);
      if (("enter".equals(shape) || "popEnter".equals(shape)) && !cursorSample().broadcast) {
        note("skip");
        skipDepth = 1;
        completed++;
        return;
      }
      note("drop");
      completed++;
      return;
    }
    note("rewrite");
    completed++;
    CursorSample sample = cursorSample();
    rewriteAll(guessLines(line, message, sample.kind, sample.length, code), 0);
  }

  private void rewriteAll(List<String> lines, int depth) {
    for (String line : lines) {
      try {
        drive(line, null, null);
      } catch (XaiopByteError err) {
        rewriteFailure(line, stripMessage(err.getMessage()), err.code, depth);
      } catch (XaiopSyntaxError err) {
        rewriteFailure(line, stripMessage(err.getMessage()), "syntax", depth);
      }
    }
  }

  private void rewriteFailure(String line, String message, String code, int depth) {
    if (depth >= 4) {
      note("drop");
      completed++;
      return;
    }
    List<String> next = guessLines(line, message, cursorSample().kind, cursorSample().length, code);
    if (next.size() == 1 && next.get(0).equals(line)) {
      note("drop");
      completed++;
      return;
    }
    note("rewrite");
    completed++;
    rewriteAll(next, depth + 1);
  }

  private void note(String action) {
    Map<String, Object> ev = new LinkedHashMap<>();
    ev.put("type", "recover");
    ev.put("mode", recover);
    ev.put("action", action);
    ev.put("line", completed + 1);
    emit(ev);
  }

  private void cancel(String key, List<List<Object>> paths) {
    if (key == null) return;
    Map<String, Object> ev = new LinkedHashMap<>();
    ev.put("type", "content-cancel");
    ev.put("key", key);
    ev.put("paths", paths);
    emit(ev);
  }

  private static String stripMessage(String message) {
    if (message != null && message.startsWith("line ") && message.contains(": ")) {
      return message.substring(message.indexOf(": ") + 2);
    }
    return message == null ? "" : message;
  }

  private static Map<String, Object> control(String header, String body) {
    Map<String, Object> ev = new LinkedHashMap<>();
    ev.put("type", "control");
    ev.put("header", header);
    ev.put("body", body);
    return ev;
  }

  private boolean fail(String code, String message) {
    return fail(code, message, lineBuf.toString(), openKey, openPaths, false);
  }

  private boolean fail(
      String code,
      String message,
      String raw,
      String key,
      List<List<Object>> paths,
      boolean midLine) {
    if (offer(code, message, raw, key, paths, midLine)) return true;
    int line = completed + 1;
    failed = true;
    Map<String, Object> ev = new LinkedHashMap<>();
    ev.put("type", "error");
    ev.put("code", code);
    ev.put("line", line);
    events.add(ev);
    throw new XaiopByteError(message, code, line);
  }

  private boolean offer(
      String code,
      String message,
      String raw,
      String key,
      List<List<Object>> paths,
      boolean midLine) {
    if (deciders.isEmpty() || inDecide) return false;
    inDecide = true;
    try {
      Map<String, Object> ctx = new LinkedHashMap<>();
      ctx.put("when", "error");
      ctx.put("code", code);
      ctx.put("message", message);
      ctx.put("line", completed + 1);
      ctx.put("raw", raw == null ? "" : raw);
      Object verdict = callDecide(ctx);
      if (verdict == Decide.DROP) {
        cancel(key, paths);
        resetAfterDecide();
        completed++;
        skipRest = midLine;
        return true;
      }
      if (verdict instanceof String) {
        cancel(key, paths);
        resetAfterDecide();
        skipRest = midLine;
        try {
          drive((String) verdict, null, null);
        } catch (RuntimeException err) {
          String msg = stripMessage(err.getMessage());
          int lineNo = completed + 1;
          failed = true;
          Map<String, Object> ev = new LinkedHashMap<>();
          ev.put("type", "error");
          ev.put("code", "syntax");
          ev.put("line", lineNo);
          events.add(ev);
          throw new XaiopByteError(msg, "syntax", lineNo);
        }
        return true;
      }
      if (verdict == Decide.STRUCTURE || verdict == Decide.GUESS) {
        String prev = recover;
        recover = verdict == Decide.STRUCTURE ? "structure" : "guess";
        onLineError(raw == null ? "" : raw, key, paths, message, code);
        recover = prev;
        resetAfterDecide();
        skipRest = midLine;
        return true;
      }
      return false;
    } finally {
      inDecide = false;
    }
  }

  private Object callDecide(Map<String, Object> detail) {
    Object value = "text".equals(detail.get("when")) ? detail.get("text") : detail.get("raw");
    boolean changed = false;
    for (Function<Map<String, Object>, Object> fn : deciders) {
      Map<String, Object> ctx = new LinkedHashMap<>();
      String when = String.valueOf(detail.get("when"));
      ctx.put("when", when);
      if ("text".equals(when)) {
        ctx.put("key", detail.get("key"));
        ctx.put("paths", detail.get("paths"));
        ctx.put("text", value);
      } else if ("line".equals(when)) {
        ctx.put("raw", value);
        ctx.put("view", LineIntercept.classifyLine(String.valueOf(value)));
      } else {
        ctx.put("code", detail.get("code"));
        ctx.put("message", detail.get("message"));
        ctx.put("line", detail.get("line"));
        ctx.put("raw", value);
      }
      Object verdict = fn.apply(ctx);
      if (verdict == Decide.DROP) return Decide.DROP;
      if (verdict == Decide.STRUCTURE || verdict == Decide.GUESS) {
        if (!"error".equals(when)) {
          throw new IllegalArgumentException("structure and guess are only valid for an error");
        }
        return verdict;
      }
      if (verdict instanceof String) {
        value = verdict;
        changed = true;
        continue;
      }
      if (verdict != null) {
        throw new IllegalArgumentException("decide hook must return a string, DROP, or null");
      }
    }
    return changed ? value : null;
  }

  private void resetAfterDecide() {
    lineBuf.setLength(0);
    pending.setLength(0);
    holdSlash = false;
    openKey = null;
    openPaths = null;
    openSilent = false;
    poison = false;
    state = "line";
    clearText();
  }

  private void clearText() {
    textPieces.clear();
    textTouched = false;
  }

  private void remember(String line) {
    if (retainWire) wireOut.add(line);
  }

  private int burnLine(String text, int i) {
    int n = text.length();
    while (i < n) {
      char c = text.charAt(i);
      i += Character.charCount(text.codePointAt(i));
      if (c == '\n' || c == '\r') {
        if (c == '\r') skipLf = true;
        skipRest = false;
        state = "line";
        break;
      }
    }
    return i;
  }

  private static String escapeContent(String text) {
    StringBuilder out = new StringBuilder(text.length());
    for (int i = 0; i < text.length(); i++) {
      char c = text.charAt(i);
      if (c == '\\') out.append("\\\\");
      else if (c == '\n') out.append("\\n");
      else if (c == '\r') out.append("\\r");
      else out.append(c);
    }
    return out.toString();
  }

  private static List<List<Object>> copyPaths(List<List<Object>> paths) {
    List<List<Object>> copy = new ArrayList<>();
    if (paths == null) return copy;
    for (List<Object> path : paths) copy.add(new ArrayList<>(path));
    return copy;
  }

  private void emit(Map<String, Object> ev) {
    if (ev.get("paths") instanceof List<?> paths) {
      List<Object> copy = new ArrayList<>();
      for (Object path : paths) copy.add(new ArrayList<>((List<?>) path));
      ev.put("paths", copy);
    }
    if (ev.get("cursors") instanceof List<?> cursors) {
      List<Object> copy = new ArrayList<>();
      for (Object path : cursors) copy.add(new ArrayList<>((List<?>) path));
      ev.put("cursors", copy);
    }
    events.add(ev);
  }

  /** Three sink modes over one byte parser. */
  public static final class Sink {
    public static final String APPEND = "append";
    public static final String REPLACE = "replace";
    public static final String CLONE = "clone";

    private final XaiopByteParser parser;
    private final List<Sub> subs = new ArrayList<>();
    private final List<Consumer<Map<String, Object>>> eventListeners = new ArrayList<>();

    public Sink(String mode, boolean symbolKeys, boolean demuxControl) {
      this(mode, symbolKeys, demuxControl, "off");
    }

    public Sink(String mode, boolean symbolKeys, boolean demuxControl, String recover) {
      this.parser = new XaiopByteParser(mode, symbolKeys, demuxControl, recover);
    }

    public Sink onDecide(Function<Map<String, Object>, Object> fn) {
      parser.onDecide(fn);
      return this;
    }

    public Sink on(
        List<Object> path,
        String mode,
        BiConsumer<String, Map<String, Object>> onText,
        BiConsumer<Object, Map<String, Object>> onCommit) {
      return on(path, mode, onText, onCommit, null, null);
    }

    public Sink on(
        List<Object> path,
        String mode,
        BiConsumer<String, Map<String, Object>> onText,
        BiConsumer<Object, Map<String, Object>> onCommit,
        Consumer<Map<String, Object>> onCancel,
        Consumer<Map<String, Object>> onRecover) {
      parser.watch(path);
      subs.add(new Sub(new ArrayList<>(path), mode, onText, onCommit, onCancel, onRecover));
      return this;
    }

    public Sink onEvent(Consumer<Map<String, Object>> listener) {
      if (listener == null) throw new IllegalArgumentException("onEvent requires a listener");
      parser.watchAll();
      eventListeners.add(listener);
      return this;
    }

    public List<Map<String, Object>> push(String chunk) {
      return dispatch(parser.push(chunk));
    }

    public List<Map<String, Object>> push(byte[] chunk) {
      return dispatch(parser.push(chunk));
    }

    public List<Map<String, Object>> finish() {
      return dispatch(parser.finish());
    }

    public Object value() {
      return parser.value();
    }

    private List<Map<String, Object>> dispatch(List<Map<String, Object>> batch) {
      List<Sub> retracted = new ArrayList<>();
      for (Map<String, Object> ev : batch) {
        for (Consumer<Map<String, Object>> listener : eventListeners) listener.accept(ev);
        String type = (String) ev.get("type");
        if ("content-cancel".equals(type)) {
          @SuppressWarnings("unchecked")
          List<List<Object>> paths = (List<List<Object>>) ev.get("paths");
          for (Sub sub : subs) {
            if (!hit(paths, sub.path)) continue;
            retracted.add(sub);
            if (sub.onCancel != null) sub.onCancel.accept(ev);
          }
          continue;
        }
        if ("recover".equals(type)) {
          for (Sub sub : retracted) {
            if (sub.onRecover != null) sub.onRecover.accept(ev);
          }
          retracted.clear();
          continue;
        }
        if (!"content-text".equals(type) && !"content-commit".equals(type)) continue;
        @SuppressWarnings("unchecked")
        List<List<Object>> paths = (List<List<Object>>) ev.get("paths");
        for (Sub sub : subs) {
          if (!hit(paths, sub.path)) continue;
          if ("content-text".equals(type) && APPEND.equals(sub.mode) && sub.onText != null) {
            sub.onText.accept((String) ev.get("text"), ev);
          }
          if ("content-commit".equals(type) && sub.onCommit != null && !APPEND.equals(sub.mode)) {
            Object value = ev.get("value");
            if (CLONE.equals(sub.mode)) value = Json.deepClone(value);
            sub.onCommit.accept(value, ev);
          }
        }
      }
      return batch;
    }

    private static boolean hit(List<List<Object>> paths, List<Object> want) {
      if (paths == null) return false;
      for (List<Object> path : paths) {
        if (path.equals(want)) return true;
      }
      return false;
    }

    private record Sub(
        List<Object> path,
        String mode,
        BiConsumer<String, Map<String, Object>> onText,
        BiConsumer<Object, Map<String, Object>> onCommit,
        Consumer<Map<String, Object>> onCancel,
        Consumer<Map<String, Object>> onRecover) {}
  }

  private static final class CursorSample {
    String kind;
    int length;
    boolean broadcast;
  }

  private boolean watching() {
    return watches != null && !forceAll;
  }

  private boolean prefix(List<Object> path, List<Object> sub) {
    if (path.size() > sub.size()) return false;
    for (int i = 0; i < path.size(); i++) {
      if (!path.get(i).equals(sub.get(i))) return false;
    }
    return true;
  }

  private boolean keeps(List<Object> path) {
    for (List<Object> sub : watches) {
      if (prefix(path, sub) || prefix(sub, path)) return true;
    }
    return false;
  }

  private boolean keepsAny(List<List<Object>> paths) {
    for (List<Object> path : paths) if (keeps(path)) return true;
    return false;
  }

  private boolean contentWatched(List<List<Object>> paths, String line) {
    if (omitDepth > 0) {
      bumpOmit(line);
      return false;
    }
    return keepsAny(paths);
  }

  private boolean structureWatched(String line, int lineNo) {
    if (omitDepth > 0) {
      bumpOmit(line);
      walk.applyStructure(line, lineNo);
      return false;
    }
    String shape = lineShape(line);
    if ("phase".equals(shape) || "exit".equals(shape) || "popEnter".equals(shape)) return true;
    List<Object> next = predictEnter(line);
    if (next != null && !keeps(next)) {
      omitDepth = 1;
      walk.applyStructure(line, lineNo);
      return false;
    }
    return true;
  }

  private void bumpOmit(String line) {
    String shape = lineShape(line);
    if ("phase".equals(shape)) {
      omitDepth = 0;
      return;
    }
    if ("enter".equals(shape)) omitDepth++;
    else if ("exit".equals(shape) || "popEnter".equals(shape)) omitDepth--;
    if (omitDepth < 0) omitDepth = 0;
  }

  private List<Object> predictEnter(String line) {
    Parser.CursorInfo info = walk.infos().get(0);
    List<Object> path = new ArrayList<>(info.path);
    if (">".equals(line) || "-".equals(line)) {
      if ("array".equals(info.kind)) path.add(info.length);
      return path;
    }
    if (line.startsWith(">")) {
      String name = line.substring(1);
      if (name.endsWith("-")) name = name.substring(0, name.length() - 1);
      for (String part : name.split(">", -1)) {
        if (!part.isEmpty()) path.add(part);
      }
      return path;
    }
    return path;
  }

  private static String lineShape(String line) {
    if (".".equals(line)) return "phase";
    if ("<".equals(line)) return "exit";
    if (line.startsWith("<")) return "popEnter";
    if ("-".equals(line) || line.startsWith(">")) return "enter";
    return "other";
  }

  private static boolean isContentLine(String line) {
    if (line == null || line.isEmpty()) return false;
    int head = line.charAt(0);
    if (deferredOpHead(head)) return line.indexOf(':') >= 0;
    if (operatorHead(head)) return false;
    return line.indexOf(':') >= 0;
  }

  private static String sanitizeName(String name) {
    String cleaned = name.replaceAll("[\\s:>@&]", "").replaceAll("^[=.!?#+-]+", "");
    return cleaned.isEmpty() ? "_" : cleaned;
  }

  private static String unescapeLoose(String value) {
    StringBuilder out = new StringBuilder();
    for (int i = 0; i < value.length(); i++) {
      char c = value.charAt(i);
      if (c != '\\') {
        out.append(c);
        continue;
      }
      if (i + 1 >= value.length()) break;
      char n = value.charAt(++i);
      if (n == 'n') out.append('\n');
      else if (n == 'r') out.append('\r');
      else if (n == '\\') out.append('\\');
      else out.append(n);
    }
    return out.toString();
  }

  private static String displayText(String rawValue) {
    int i = 0;
    if (rawValue.startsWith(" ")) {
      while (i < rawValue.length() && rawValue.charAt(i) == ' ') i++;
    }
    return unescapeLoose(rawValue.substring(i));
  }

  private static String relaxEscapes(String line) {
    int colon = line.indexOf(':');
    if (colon < 0) return bareAsContent(line, "object");
    String raw = line.substring(colon + 1);
    if (raw.endsWith("\\")) raw = raw.substring(0, raw.length() - 1);
    return line.substring(0, colon) + ": " + unescapeLoose(raw);
  }

  private static String bareAsContent(String line, String kind) {
    if ("array".equals(kind)) return ": " + line;
    return sanitizeName(line) + ": " + line;
  }

  private static String sanitizeOperator(String line) {
    String collapsed = line.replaceAll(">{2,}", ">");
    if (collapsed.startsWith("<")) return "<" + sanitizeName(collapsed.substring(1));
    boolean array = collapsed.startsWith(">") && collapsed.endsWith("-") && collapsed.length() > 2;
    String body = collapsed.startsWith(">") || collapsed.startsWith("<") ? collapsed.substring(1) : collapsed;
    if (array) body = body.substring(0, body.length() - 1);
    List<String> kept = new ArrayList<>();
    for (String part : body.split(">", -1)) kept.add(sanitizeName(part));
    if (kept.isEmpty()) return array ? ">_-" : ">_";
    if (array && kept.size() == 1) return ">" + kept.get(0) + "-";
    return ">" + String.join(">", kept);
  }

  private static List<String> enterChain(String line) {
    String rest = line.substring(1);
    int colon = rest.indexOf(':');
    if (colon >= 0) rest = rest.substring(0, colon);
    List<String> out = new ArrayList<>();
    for (String part : rest.split(">", -1)) {
      if (part.isEmpty()) continue;
      out.add(">" + sanitizeName(part));
    }
    if (out.isEmpty()) out.add(">_");
    return out;
  }

  private static List<String> questionLines(String line, int length) {
    String rest = line.substring(1);
    if (rest.matches("\\d+")) {
      int idx = Integer.parseInt(rest);
      int have = length < 0 ? 0 : length;
      int extra = Math.max(1, idx - have + 1);
      List<String> out = new ArrayList<>();
      for (int i = 0; i < extra; i++) {
        if (i > 0) out.add("<");
        out.add(">");
      }
      return out;
    }
    if (rest.indexOf(':') > 0) return List.of(">", rest);
    return List.of(">");
  }

  private static List<String> guessLines(
      String line, String message, String kind, int length, String code) {
    String msg = message == null ? "" : message;
    if ("address-operator".equals(code)) return enterChain(line);
    if (msg.contains("empty line")) return List.of();
    if (msg.contains("unknown Content escape") || msg.contains("incomplete Content escape")) {
      return List.of(relaxEscapes(line));
    }
    if (msg.contains("Bare Label") || msg.contains("unknown line form")) {
      return List.of(bareAsContent(line, kind));
    }
    if (msg.contains("invalid label name") || msg.contains("same-symbol stacking")) {
      return List.of(sanitizeOperator(line));
    }
    if (msg.contains("< at Root")) return List.of();
    if (msg.contains("bare > after fragment")) return List.of();
    if (msg.contains("bare - cannot open root array")) return List.of(">_-");
    if (msg.contains("while Cursor is inside an array")) return List.of("<", line);
    if (msg.contains("not valid on a scalar") || msg.contains("Content is not valid on a scalar")) {
      return List.of("<", ">", line);
    }
    if (msg.contains("only valid at array level")) {
      return List.of(">_-", ":" + line.substring(line.indexOf(':') + 1));
    }
    if (msg.contains("requires an array")) {
      List<String> out = new ArrayList<>();
      out.add(">_-");
      out.addAll(questionLines(line, 0));
      return out;
    }
    if (msg.contains("matched no array") || msg.contains("out of range")) {
      return questionLines(line, length);
    }
    if (msg.contains("not found")
        || msg.contains("no match")
        || msg.contains("before any tree")
        || msg.contains("empty = path")
        || (msg.contains("invalid") && msg.contains("path"))
        || msg.contains("address-operator")) {
      if (msg.contains("empty = path") || msg.contains("empty ? selector")) return List.of();
      if (line.startsWith("&")) return List.of();
      if (line.startsWith("?")) return questionLines(line, length);
      return enterChain(line);
    }
    if (msg.contains("bare &")
        || msg.contains("&path")
        || msg.contains("cannot delete")
        || msg.contains("deletes the current")) {
      return List.of();
    }
    if (msg.contains("broadcast mode is active")) return List.of(".", line);
    if (line.startsWith(">")) return List.of(sanitizeOperator(line));
    if ("-".equals(line)) return List.of(">_-");
    if (line.startsWith("<")) return List.of();
    if (".".equals(line)) return List.of(".");
    return List.of(bareAsContent(line, kind));
  }

  private static final class Walk {
    final boolean symbolKeys;
    String docKind = "none";
    Node root;
    final List<Frame> stack = new ArrayList<>();

    Walk(boolean symbolKeys) {
      this.symbolKeys = symbolKeys;
    }

    List<Object> path() {
      List<Object> segs = new ArrayList<>();
      for (Frame fr : stack) {
        if (fr.key != null) segs.add(fr.key);
        if (fr.index != null) segs.add(fr.index);
      }
      return segs;
    }

    List<Parser.CursorInfo> infos() {
      if (stack.isEmpty()) return List.of(new Parser.CursorInfo(List.of(), "none", -1));
      Frame top = stack.get(stack.size() - 1);
      String kind = top.node.t;
      if ("fragment".equals(docKind) && stack.size() == 1) kind = "fragment";
      int length = "array".equals(top.node.t) ? top.node.kids.size() : -1;
      return List.of(new Parser.CursorInfo(path(), kind, length));
    }

    void applyContent(String key, int line) {
      if ("none".equals(docKind)) ensureFragment();
      Frame cur = current(line);
      if ("scalar".equals(cur.node.t)) {
        throw new XaiopSyntaxError(
            "Content is not valid on a scalar array element (use & to delete or . to reset)", line);
      }
      if ("array".equals(cur.node.t)) {
        cur.node.kids.add(Node.scalar());
        return;
      }
      if (key.isEmpty()) {
        throw new XaiopSyntaxError(":value scalar Content is only valid at array level", line);
      }
      cur.node.map.put(key, Node.scalar());
    }

    void applyStructure(String lineText, int lineNo) {
      if (lineText.isEmpty()) {
        throw new XaiopSyntaxError("empty line is a Content syntax error", lineNo);
      }
      char head = lineText.charAt(0);
      if (!operatorHead(head)) {
        throw new XaiopSyntaxError(
            "Bare Label or unknown line form: " + quote(lineText), lineNo);
      }
      if (head == '#') return;
      if (".".equals(lineText)) {
        reset();
        return;
      }
      if ("<".equals(lineText)) {
        pop(lineNo);
        return;
      }
      if (head == '<' && lineText.length() > 1) {
        String name = LabelEscape.decodeWireLabel(lineText.substring(1), symbolKeys);
        assertName(name, lineNo);
        pop(lineNo);
        namedObject(name, lineNo);
        return;
      }
      if (ADDRESS.contains((int) head)) {
        throw new XaiopByteError("walk mode rejects " + head, "address-operator", lineNo);
      }
      if (">".equals(lineText)) {
        anonObject(lineNo);
        return;
      }
      if ("-".equals(lineText)) {
        anonArray(lineNo);
        return;
      }
      if (head == '>' && lineText.length() > 2 && lineText.endsWith("-")) {
        String name = LabelEscape.decodeWireLabel(lineText.substring(1, lineText.length() - 1), symbolKeys);
        assertName(name, lineNo);
        namedArray(name, lineNo);
        return;
      }
      if (head == '>' && lineText.length() > 1) {
        if (lineText.contains(">>")) {
          throw new XaiopSyntaxError("same-symbol stacking >> is forbidden", lineNo);
        }
        String name = lineText.substring(1);
        if (name.indexOf('>') >= 0) {
          String[] parts = name.split(">", -1);
          List<String> logical = new ArrayList<>();
          for (String part : parts) {
            String decoded = LabelEscape.decodeWireLabel(part, symbolKeys);
            assertName(decoded, lineNo);
            logical.add(decoded);
          }
          for (String part : logical) namedObject(part, lineNo);
          return;
        }
        String logical = LabelEscape.decodeWireLabel(name, symbolKeys);
        assertName(logical, lineNo);
        namedObject(logical, lineNo);
        return;
      }
      throw new XaiopSyntaxError("Bare Label or unknown line form: " + quote(lineText), lineNo);
    }

    private void ensureFragment() {
      if ("object".equals(docKind) || "array".equals(docKind)) return;
      if (!"fragment".equals(docKind)) {
        docKind = "fragment";
        root = Node.obj();
        stack.clear();
        stack.add(new Frame(root, null, null));
      }
      if (stack.isEmpty()) stack.add(new Frame(root, null, null));
    }

    private Frame current(int line) {
      if (stack.isEmpty()) {
        throw new XaiopSyntaxError("Cursor is at Root with no container", line);
      }
      return stack.get(stack.size() - 1);
    }

    private void pop(int line) {
      if (stack.size() <= 1) throw new XaiopSyntaxError("< at Root is illegal", line);
      stack.remove(stack.size() - 1);
    }

    private void reset() {
      if ("none".equals(docKind)) {
        stack.clear();
        return;
      }
      stack.clear();
      stack.add(new Frame(root, null, null));
    }

    private void anonObject(int line) {
      if ("none".equals(docKind)) {
        root = Node.obj();
        docKind = "object";
        stack.clear();
        stack.add(new Frame(root, null, null));
        return;
      }
      if ("fragment".equals(docKind)) {
        throw new XaiopSyntaxError(
            "bare > after fragment bindings: declare anonymous root first with a leading >, or stay in fragment with >name",
            line);
      }
      Frame cur = current(line);
      if ("array".equals(cur.node.t)) {
        int idx = cur.node.kids.size();
        Node child = Node.obj();
        cur.node.kids.add(child);
        stack.add(new Frame(child, null, idx));
        return;
      }
      if ("object".equals(cur.node.t)) return;
      throw new XaiopSyntaxError(
          "bare > creates an array element or root object; unexpected Cursor kind", line);
    }

    private void anonArray(int line) {
      if ("none".equals(docKind)) {
        root = Node.arr();
        docKind = "array";
        stack.clear();
        stack.add(new Frame(root, null, null));
        return;
      }
      if ("fragment".equals(docKind)) {
        throw new XaiopSyntaxError(
            "bare - cannot open root array after fragment mode began; start the Stream with -",
            line);
      }
      Frame cur = current(line);
      if ("array".equals(cur.node.t)) {
        int idx = cur.node.kids.size();
        Node child = Node.arr();
        cur.node.kids.add(child);
        stack.add(new Frame(child, null, idx));
        return;
      }
      throw new XaiopSyntaxError(
          "bare - opens a nested array element or root array; for a named array use >name-", line);
    }

    private void namedObject(String name, int line) {
      if ("none".equals(docKind) || ("fragment".equals(docKind) && stack.isEmpty())) ensureFragment();
      Frame cur = current(line);
      if ("array".equals(cur.node.t)) {
        throw new XaiopSyntaxError(
            ">name while Cursor is inside an array (use < to leave array first): >" + name, line);
      }
      Node existing = cur.node.map.get(name);
      if (existing != null && "object".equals(existing.t)) {
        stack.add(new Frame(existing, name, null));
        return;
      }
      Node next = Node.obj();
      cur.node.map.put(name, next);
      stack.add(new Frame(next, name, null));
    }

    private void namedArray(String name, int line) {
      if ("none".equals(docKind)) ensureFragment();
      Frame cur = current(line);
      if ("array".equals(cur.node.t)) {
        throw new XaiopSyntaxError(
            ">name- while Cursor is inside an array (use < to leave first): >" + name + "-", line);
      }
      Node existing = cur.node.map.get(name);
      if (existing != null && "array".equals(existing.t)) {
        stack.add(new Frame(existing, name, null));
        return;
      }
      Node next = Node.arr();
      cur.node.map.put(name, next);
      stack.add(new Frame(next, name, null));
    }

    private void assertName(String name, int line) {
      if (name.isEmpty() || name.chars().anyMatch(Character::isWhitespace) || name.indexOf(':') >= 0) {
        throw new XaiopSyntaxError("invalid label name: " + quote(name), line);
      }
      if (!symbolKeys && (name.indexOf('@') >= 0 || name.indexOf('&') >= 0)) {
        throw new XaiopSyntaxError("invalid label name: " + quote(name), line);
      }
    }

    private static String quote(String s) {
      return "\"" + s + "\"";
    }
  }

  private static final class Node {
    final String t;
    final Map<String, Node> map = new LinkedHashMap<>();
    final List<Node> kids = new ArrayList<>();

    private Node(String t) {
      this.t = t;
    }

    static Node obj() {
      return new Node("object");
    }

    static Node arr() {
      return new Node("array");
    }

    static Node scalar() {
      return new Node("scalar");
    }
  }

  private static final class Frame {
    final Node node;
    final String key;
    final Integer index;

    Frame(Node node, String key, Integer index) {
      this.node = node;
      this.key = key;
      this.index = index;
    }
  }
}
