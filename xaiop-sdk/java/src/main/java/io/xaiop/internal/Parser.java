package io.xaiop.internal;

import io.xaiop.Json;
import io.xaiop.XaiopFragment;
import io.xaiop.XaiopSyntaxError;
import io.xaiop.compat.CompatFixId;

import java.util.ArrayList;
import java.util.Comparator;
import java.util.IdentityHashMap;
import java.util.LinkedHashMap;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.TreeSet;
import java.util.regex.Pattern;

/**
 * Deterministic XAIOP parser (protocol 0.8.0, including the 0.7 line set).
 * Silent repair exists only under an explicit compatibility policy.
 *
 * <p>Faithful port of the internal {@code class Parser} from the Node.js SDK's
 * {@code parse.ts}, including broadcast (multi-cursor) mode, exact/fuzzy path location,
 * {@code &} delete, {@code #} annotation ignore, compat line rewriting and pop-and-retry
 * recovery. Objects are {@link LinkedHashMap} (insertion order preserved); arrays are
 * {@link ArrayList}.
 */
public final class Parser {

  /** Kind of a container a cursor Frame points at. */
  public enum NodeKind {
    OBJECT,
    ARRAY,
    FRAGMENT,
    SCALAR
  }

  private enum DocKind {
    NONE,
    OBJECT,
    ARRAY,
    FRAGMENT
  }

  private enum Phase {
    INIT,
    ACTIVE
  }

  /**
   * One Cursor stack frame: a container kind plus the live container reference.
   * {@code viaKey} is the named key used to enter this frame ({@code null} for anonymous /
   * root / array-element frames). Used by {@link #cursorRestoreLines()}.
   */
  static final class Frame {
    final NodeKind kind;
    final Object value;
    String viaKey;
    /** Index in parent array when this frame is a direct array element; {@code -1} otherwise. */
    int viaIndex;

    Frame(NodeKind kind, Object value) {
      this(kind, value, null, -1);
    }

    Frame(NodeKind kind, Object value, String viaKey) {
      this(kind, value, viaKey, -1);
    }

    Frame(NodeKind kind, Object value, String viaKey, int viaIndex) {
      this.kind = kind;
      this.value = value;
      this.viaKey = viaKey;
      this.viaIndex = viaIndex;
    }
  }

  private final String source;
  private List<String> lines;
  private int lineNo;
  /** Lines accepted via feedLine (live mode). */
  private int fed;
  /** Whether forcedRoot injection has been decided. */
  private boolean compatRootReady;
  /** {@code null} means JS {@code undefined} (doc not yet created); otherwise a Map or List. */
  private Object root;
  private Map<String, Object> fragmentEntries;
  private DocKind docKind = DocKind.NONE;
  private List<Frame> stack = new ArrayList<>();
  /**
   * When set, write/pop ops fan out to every cursor stack (broadcast mode after {@code !}).
   * Cleared by {@code .}.
   */
  private List<List<Frame>> broadcastStacks;
  private Phase phase = Phase.INIT;
  /** Fine-grained compatibility policy, or {@code null} for strict (protocol-faithful) parse. */
  private final Map<CompatFixId, Boolean> compat;
  /** Decode U+001F label escapes (pair with encode {@code symbolKeys}). */
  private final boolean symbolKeys;
  /**
   * Element addresses, keyed by array identity. Parallel to the array; {@code null} slots have no
   * address. Absent from materialized JSON.
   */
  private final IdentityHashMap<Object, ArrayList<String>> elemAddrs = new IdentityHashMap<>();

  public Parser(String source, Map<CompatFixId, Boolean> compat) {
    this(source, compat, false);
  }

  public Parser(String source, Map<CompatFixId, Boolean> compat, boolean symbolKeys) {
    if (source == null) {
      throw new NullPointerException("XAIOP source must be a string");
    }
    this.source = source;
    this.lines = null;
    this.compat = compat;
    this.symbolKeys = symbolKeys;
  }

  public static Parser createLive(Map<CompatFixId, Boolean> compat) {
    return createLive(compat, false);
  }

  public static Parser createLive(Map<CompatFixId, Boolean> compat, boolean symbolKeys) {
    return new Parser("", compat, symbolKeys);
  }

  private String logicalName(String wireName) {
    return LabelEscape.decodeWireLabel(wireName, symbolKeys);
  }

  public void feedLine(String line) {
    if (line == null) {
      throw new NullPointerException("XAIOP live feedLine requires a string");
    }
    fed += 1;
    lineNo = fed;
    String logical = fed == 1 ? stripBom(line) : line;
    if (fixEnabled(CompatFixId.forcedRoot) && !compatRootReady) {
      compatRootReady = true;
      injectCompatRootIfNeeded(logical);
    }
    if (logical.isEmpty()) {
      throw new XaiopSyntaxError("empty line is a Content syntax error", lineNo);
    }
    handleLineCompat(logical);
  }

  /** Compatibility forcedRoot for live feeds (mirrors {@link #ensureCompatRootOpener()}). */
  private void injectCompatRootIfNeeded(String firstLine) {
    String first = rewriteCompatLine(firstLine);
    if (first.equals(">") || first.equals("-")) {
      return;
    }
    LinkedHashMap<String, Object> obj = new LinkedHashMap<>();
    root = obj;
    docKind = DocKind.OBJECT;
    fragmentEntries = null;
    stack = new ArrayList<>();
    stack.add(new Frame(NodeKind.OBJECT, obj));
    phase = Phase.ACTIVE;
  }

  public Object result() {
    if (docKind == DocKind.FRAGMENT) {
      return new XaiopFragment(fragmentEntries != null ? fragmentEntries : new LinkedHashMap<>());
    }
    if (root == null) {
      return new LinkedHashMap<String, Object>();
    }
    return root;
  }

  public boolean isCompatibilityMode() {
    return compat != null;
  }

  public boolean fixEnabled(CompatFixId id) {
    return compat != null && Boolean.TRUE.equals(compat.get(id));
  }

  private List<String> lines() {
    if (lines == null) {
      lines = splitLines(source);
    }
    return lines;
  }

  public Object parse() {
    if (fixEnabled(CompatFixId.forcedRoot)) {
      ensureCompatRootOpener();
      compatRootReady = true;
    }
    if (compat == null) {
      return parseOneShot(source);
    }
    List<String> ls = lines();
    for (int i = 0; i < ls.size(); i++) {
      lineNo = i + 1;
      // BOM only appears on the first physical line of a stream/document.
      String line = i == 0 ? stripBom(ls.get(i)) : ls.get(i);
      if (line.isEmpty()) {
        throw new XaiopSyntaxError("empty line is a Content syntax error", lineNo);
      }
      handleLineCompat(line);
    }
    return result();
  }

  /** Feed the wire without materializing a full line list (STRICT hot path). */
  private Object parseOneShot(String src) {
    int n = src.length();
    int start = 0;
    int ln = 0;
    while (start <= n) {
      if (start == n) break;
      int i = start;
      while (i < n) {
        char c = src.charAt(i);
        if (c == '\n' || c == '\r') break;
        i++;
      }
      String line = src.substring(start, i);
      int next;
      if (i < n) {
        if (src.charAt(i) == '\r' && i + 1 < n && src.charAt(i + 1) == '\n') {
          next = i + 2;
        } else {
          next = i + 1;
        }
      } else {
        next = n;
      }
      if (line.isEmpty()) {
        if (restOnlyEols(src, next)) break;
        ln++;
        throw new XaiopSyntaxError("empty line is a Content syntax error", ln);
      }
      ln++;
      lineNo = ln;
      if (ln == 1) {
        line = stripBom(line);
        if (line.isEmpty()) {
          throw new XaiopSyntaxError("empty line is a Content syntax error", ln);
        }
      }
      handleLine(line);
      if (next >= n) break;
      start = next;
    }
    return result();
  }

  private static boolean restOnlyEols(String src, int from) {
    for (int i = from; i < src.length(); i++) {
      char c = src.charAt(i);
      if (c != '\n' && c != '\r') return false;
    }
    return true;
  }

  /**
   * Compatibility only: outer document must be a complete anonymous object or array.
   * First line {@code >} or {@code -} &rarr; leave as declared. Otherwise inject an empty
   * object root (same effect as a missing leading {@code >}), so {@code >name} / Content
   * do not enter fragment mode.
   */
  private void ensureCompatRootOpener() {
    List<String> ls = lines();
    if (ls.isEmpty()) {
      return;
    }
    String first = rewriteCompatLine(stripBom(ls.get(0)));
    if (first.equals(">") || first.equals("-")) {
      return;
    }
    LinkedHashMap<String, Object> obj = new LinkedHashMap<>();
    root = obj;
    docKind = DocKind.OBJECT;
    fragmentEntries = null;
    stack = new ArrayList<>();
    stack.add(new Frame(NodeKind.OBJECT, obj));
    phase = Phase.ACTIVE;
  }

  private static final Pattern BARE_NAME_ARRAY_RE = Pattern.compile("^[A-Za-z_][A-Za-z0-9_]*-$");
  private static final Pattern TRAILING_WS_RE = Pattern.compile("\\s+$");

  /**
   * Compatibility-only deterministic line rewrites for common LLM slips.
   * Honours {@code rewriteBareNameArray} and {@code rewriteEnterLine} independently.
   */
  private String rewriteCompatLine(String line) {
    boolean bareArray = fixEnabled(CompatFixId.rewriteBareNameArray);
    boolean enterLine = fixEnabled(CompatFixId.rewriteEnterLine);
    if (!bareArray && !enterLine) {
      return line;
    }

    // Trailing spaces (model padding); does not touch "key: value" forced-string rule.
    String s = enterLine ? TRAILING_WS_RE.matcher(line).replaceAll("") : line;
    if (s.isEmpty()) return line;

    // bare `aliases-` / `tags-` (missing `>`) -> `>aliases-`
    if (bareArray && BARE_NAME_ARRAY_RE.matcher(s).matches()) {
      return ">" + s;
    }

    if (enterLine && s.startsWith(">") && s.length() > 1) {
      String rest = s.substring(1);
      String trimmedRest = rest.trim();
      // `>  ` / `>   ` -> bare `>`
      if (trimmedRest.isEmpty()) {
        return ">";
      }
      // `>  characters-` -> `>characters-`
      if (BARE_NAME_ARRAY_RE.matcher(trimmedRest).matches()) {
        return ">" + trimmedRest;
      }
      // `>shard_index:1` / `> id:x` -- Label names cannot contain `:`; unique intent is Content
      if (trimmedRest.contains(":")) {
        return trimmedRest;
      }
      // `>  meta` -> `>meta`
      if (!trimmedRest.equals(rest)) {
        return ">" + trimmedRest;
      }
    }

    return s;
  }

  /** Strict handle, or compatibility path with optional rewrite / ignore / pop-and-retry. */
  private void handleLineCompat(String line) {
    if (compat == null) {
      handleLine(line);
      return;
    }

    String effective = rewriteCompatLine(line);
    if (effective.isEmpty()) {
      throw new XaiopSyntaxError("empty line is a Content syntax error", lineNo);
    }

    // Root 上多余的裸 `<`（典型：`.` 后再写 `<`）无合法语义 -> 忽略
    if (fixEnabled(CompatFixId.ignoreBareLeaveAtRoot)
        && effective.equals("<")
        && isAtDocumentRoot()) {
      return;
    }

    try {
      handleLine(effective);
    } catch (XaiopSyntaxError err) {
      if (!fixEnabled(CompatFixId.popAndRetry)) throw err;
      recoverByPopping(effective, err);
    }
  }

  /** Cursor is on the document root frame (or empty); bare {@code <} is illegal here. */
  private boolean isAtDocumentRoot() {
    return stack.size() <= 1;
  }

  /**
   * Pop one level at a time and re-apply {@code line} until:
   * <ul>
   *   <li>it succeeds, or
   *   <li>the error message changes (stop; throw the new error), or
   *   <li>Cursor cannot pop further (throw the original error).
   * </ul>
   */
  private void recoverByPopping(String line, XaiopSyntaxError originalErr) {
    String originalKey = syntaxErrorKey(originalErr);
    while (stack.size() > 1) {
      try {
        popOnly();
      } catch (XaiopSyntaxError e) {
        throw originalErr;
      }
      try {
        handleLine(line);
        return;
      } catch (XaiopSyntaxError err2) {
        if (!syntaxErrorKey(err2).equals(originalKey)) {
          throw err2;
        }
      }
    }
    throw originalErr;
  }

  private void handleLine(String line) {
    if (line.isEmpty()) {
      throw new XaiopSyntaxError(
          "Bare Label or unknown line form: " + Json.stringify(line), lineNo);
    }

    // Content fast-path: typical nested Encode wires are mostly key:value lines.
    char head = line.charAt(0);
    // `+ ~ ^ % '` are operators only when the line has no colon; a colon keeps 0.7 content.
    if (head == '+' || head == '~' || head == '^' || head == '%' || head == '\'') {
      if (line.indexOf(':') >= 0) {
        handleContentLine(line);
        return;
      }
      if (head == '+') {
        insertEmpty(line);
        return;
      }
      if (head == '~') {
        moveOrCopy(line, false);
        return;
      }
      if (head == '^') {
        moveOrCopy(line, true);
        return;
      }
      if (head == '%') {
        renameLabel(line);
        return;
      }
      appendAddressedScalar(line);
      return;
    }
    if (!isOperatorLineHead(head)) {
      handleContentLine(line);
      return;
    }

    // Protocol 0.6.0+: standalone custom-annotation line — no Cursor / tree effect.
    if (head == '#') {
      return;
    }

    if (line.equals(".")) {
      resetToRoot();
      return;
    }

    if (line.equals("<")) {
      precheckBroadcastPop();
      if (broadcastStacks == null) {
        popOnly();
      } else {
        runOnCursors(this::popOnly);
      }
      return;
    }

    if (head == '<' && line.length() > 1) {
      String name = logicalName(line.substring(1));
      assertName(name, lineNo, symbolKeys);
      precheckBroadcastPop();
      if (broadcastStacks == null) {
        popOnly();
        createEnterNamedObject(name);
      } else {
        runOnCursors(
            () -> {
              popOnly();
              createEnterNamedObject(name);
            });
      }
      return;
    }

    if (head == '=') {
      requireNotBroadcast("=");
      locatePath(line.substring(1));
      return;
    }

    if (head == '@') {
      exactEnter(line.substring(1));
      return;
    }

    if (head == '!') {
      requireNotBroadcast("!");
      broadcastEnter(line.substring(1));
      return;
    }

    if (head == '?') {
      selectArrayElement(line.substring(1));
      return;
    }

    if (head == '&') {
      if (line.length() == 1) {
        deleteCurrentArrayElement();
        return;
      }
      deleteAtPath(line.substring(1));
      return;
    }

    if (line.equals(">")) {
      if (broadcastStacks == null) {
        createEnterAnonymousObject();
      } else {
        runOnCursors(this::createEnterAnonymousObject);
      }
      return;
    }

    if (line.equals("-")) {
      if (broadcastStacks == null) {
        createEnterAnonymousArray();
      } else {
        runOnCursors(this::createEnterAnonymousArray);
      }
      return;
    }

    if (head == '>' && line.endsWith("-") && line.length() > 2) {
      String name = logicalName(line.substring(1, line.length() - 1));
      assertName(name, lineNo, symbolKeys);
      if (broadcastStacks == null) {
        createEnterNamedArray(name);
      } else {
        runOnCursors(() -> createEnterNamedArray(name));
      }
      return;
    }

    if (head == '>' && line.length() > 1) {
      if (line.contains(">>")) {
        throw new XaiopSyntaxError("same-symbol stacking >> is forbidden", lineNo);
      }
      String name = line.substring(1);
      // Array cursor + `>'addr` (no further `>`, not a `>name-`) appends an addressed object.
      // Any other cursor keeps the 0.7 key `'…`.
      if (name.startsWith("'") && name.indexOf('>') < 0 && cursorsOnArray()) {
        appendAddressedObject(name.substring(1));
        return;
      }
      // In-line >a>b composition: allow split
      if (name.indexOf('>') >= 0) {
        List<String> parts = splitKeepEmpty(name);
        List<String> logicalParts = new ArrayList<>(parts.size());
        for (String p : parts) {
          String logical = logicalName(p);
          assertName(logical, lineNo, symbolKeys);
          logicalParts.add(logical);
        }
        if (broadcastStacks == null) {
          for (String p : logicalParts) createEnterNamedObject(p);
        } else {
          runOnCursors(
              () -> {
                for (String p : logicalParts) createEnterNamedObject(p);
              });
        }
        return;
      }
      String logical = logicalName(name);
      assertName(logical, lineNo, symbolKeys);
      if (broadcastStacks == null) {
        createEnterNamedObject(logical);
      } else {
        runOnCursors(() -> createEnterNamedObject(logical));
      }
      return;
    }

    handleContentLine(line);
  }

  private void handleContentLine(String line) {
    int colon = line.indexOf(':');
    if (colon == -1) {
      throw new XaiopSyntaxError(
          "Bare Label or unknown line form: " + Json.stringify(line), lineNo);
    }
    String key = logicalName(line.substring(0, colon));
    Object value = parseValue(line.substring(colon + 1), lineNo);
    if (broadcastStacks == null) {
      // Hot path: STRICT one-shot Encode wires never broadcast.
      writeContent(key, value);
    } else {
      runOnCursors(() -> writeContent(key, value));
    }
  }

  /** ASCII operator-line heads (content keys never start with these in STRICT). */
  private static boolean isOperatorLineHead(char c) {
    switch (c) {
      case '>':
      case '<':
      case '=':
      case '!':
      case '&':
      case '#':
      case '.':
      case '-':
      case '@':
      case '?':
        return true;
      default:
        return false;
    }
  }

  private void requireNotBroadcast(String op) {
    if (broadcastStacks != null) {
      throw new XaiopSyntaxError(
          op + " while broadcast mode is active (emit . to reset first)", lineNo);
    }
  }

  /** Fail before any pop if any broadcast cursor cannot leave. */
  private void precheckBroadcastPop() {
    if (broadcastStacks == null) return;
    for (List<Frame> st : broadcastStacks) {
      if (st.size() <= 1) {
        throw new XaiopSyntaxError("< at Root is illegal", lineNo);
      }
    }
  }

  private interface Op {
    void run();
  }

  /**
   * Run a mutating op on the single Cursor, or fan out to every broadcast Cursor.
   * On any failure, the error propagates (all-or-nothing intent; earlier cursors may
   * already have mutated shared tree nodes).
   */
  private void runOnCursors(Op fn) {
    if (broadcastStacks == null) {
      fn.run();
      return;
    }
    List<List<Frame>> stacks = broadcastStacks;
    for (int i = 0; i < stacks.size(); i++) {
      stack = new ArrayList<>(stacks.get(i));
      fn.run();
      stacks.set(i, stack);
    }
    stack = new ArrayList<>(stacks.get(0));
  }

  private void ensureDocumentObjectRoot() {
    if (phase == Phase.INIT || docKind == DocKind.NONE) {
      LinkedHashMap<String, Object> obj = new LinkedHashMap<>();
      root = obj;
      docKind = DocKind.OBJECT;
      fragmentEntries = null;
      stack = new ArrayList<>();
      stack.add(new Frame(NodeKind.OBJECT, obj));
      phase = Phase.ACTIVE;
    }
  }

  /** Enter fragment mode: bindings at Root without anonymous outer object. */
  private void ensureFragmentRoot() {
    if (docKind == DocKind.OBJECT || docKind == DocKind.ARRAY) {
      return;
    }
    if (docKind != DocKind.FRAGMENT) {
      docKind = DocKind.FRAGMENT;
      fragmentEntries = new LinkedHashMap<>();
      root = null;
      stack = new ArrayList<>();
      stack.add(new Frame(NodeKind.FRAGMENT, fragmentEntries));
      phase = Phase.ACTIVE;
    }
  }

  private void resetToRoot() {
    broadcastStacks = null;
    if (docKind == DocKind.NONE) {
      stack = new ArrayList<>();
      phase = Phase.INIT;
      return;
    }
    if (docKind == DocKind.FRAGMENT) {
      stack = new ArrayList<>();
      stack.add(new Frame(NodeKind.FRAGMENT, fragmentEntries));
      phase = Phase.ACTIVE;
      return;
    }
    stack = new ArrayList<>();
    stack.add(new Frame(docKind == DocKind.ARRAY ? NodeKind.ARRAY : NodeKind.OBJECT, root));
    phase = Phase.ACTIVE;
  }

  private Frame current() {
    if (stack.isEmpty()) {
      throw new XaiopSyntaxError("Cursor is at Root with no container", lineNo);
    }
    return stack.get(stack.size() - 1);
  }

  private void popOnly() {
    if (stack.size() <= 1) {
      throw new XaiopSyntaxError("< at Root is illegal", lineNo);
    }
    stack.remove(stack.size() - 1);
  }

  @SuppressWarnings("unchecked")
  private void createEnterAnonymousObject() {
    if (phase == Phase.INIT || docKind == DocKind.NONE) {
      LinkedHashMap<String, Object> obj = new LinkedHashMap<>();
      root = obj;
      docKind = DocKind.OBJECT;
      fragmentEntries = null;
      stack = new ArrayList<>();
      stack.add(new Frame(NodeKind.OBJECT, obj));
      phase = Phase.ACTIVE;
      return;
    }
    if (docKind == DocKind.FRAGMENT) {
      throw new XaiopSyntaxError(
          "bare > after fragment bindings: declare anonymous root first with a leading >, or"
              + " stay in fragment with >name",
          lineNo);
    }
    Frame cur = current();
    if (cur.kind == NodeKind.ARRAY) {
      LinkedHashMap<String, Object> obj = new LinkedHashMap<>();
      List<Object> arr = (List<Object>) cur.value;
      arr.add(obj);
      notePush(arr, null);
      stack.add(new Frame(NodeKind.OBJECT, obj, null, arr.size() - 1));
      return;
    }
    if (cur.kind == NodeKind.OBJECT) {
      // Already on an object: create-or-update -- re-enter current (modify), do not nest.
      return;
    }
    throw new XaiopSyntaxError(
        "bare > creates an array element or root object; unexpected Cursor kind", lineNo);
  }

  @SuppressWarnings("unchecked")
  private void createEnterAnonymousArray() {
    if (phase == Phase.INIT || docKind == DocKind.NONE) {
      ArrayList<Object> arr = new ArrayList<>();
      root = arr;
      docKind = DocKind.ARRAY;
      fragmentEntries = null;
      stack = new ArrayList<>();
      stack.add(new Frame(NodeKind.ARRAY, arr));
      phase = Phase.ACTIVE;
      return;
    }
    if (docKind == DocKind.FRAGMENT) {
      throw new XaiopSyntaxError(
          "bare - cannot open root array after fragment mode began; start the Stream with -",
          lineNo);
    }
    Frame cur = current();
    ArrayList<Object> arr = new ArrayList<>();
    if (cur.kind == NodeKind.ARRAY) {
      List<Object> parent = (List<Object>) cur.value;
      parent.add(arr);
      notePush(parent, null);
      stack.add(new Frame(NodeKind.ARRAY, arr, null, parent.size() - 1));
      return;
    }
    throw new XaiopSyntaxError(
        "bare - opens a nested array element or root array; for a named array use >name-",
        lineNo);
  }

  @SuppressWarnings("unchecked")
  private void createEnterNamedObject(String name) {
    if (phase == Phase.INIT || docKind == DocKind.NONE) {
      ensureFragmentRoot();
    } else if (docKind == DocKind.FRAGMENT && stack.isEmpty()) {
      ensureFragmentRoot();
    }
    Frame cur = current();
    if (cur.kind == NodeKind.ARRAY) {
      throw new XaiopSyntaxError(
          ">name while Cursor is inside an array (use < to leave array first): >" + name,
          lineNo);
    }
    if (cur.kind == NodeKind.SCALAR) {
      throw new XaiopSyntaxError(
          ">name is not valid on a scalar array element: >" + name, lineNo);
    }
    Map<String, Object> obj = (Map<String, Object>) cur.value;
    Object existing = obj.get(name);
    if (existing instanceof Map<?, ?> existingMap) {
      stack.add(new Frame(NodeKind.OBJECT, existingMap, name));
      return;
    }
    LinkedHashMap<String, Object> next = new LinkedHashMap<>(8);
    obj.put(name, next);
    stack.add(new Frame(NodeKind.OBJECT, next, name));
  }

  @SuppressWarnings("unchecked")
  private void createEnterNamedArray(String name) {
    if (phase == Phase.INIT || docKind == DocKind.NONE) {
      ensureFragmentRoot();
    }
    Frame cur = current();
    if (cur.kind == NodeKind.ARRAY) {
      throw new XaiopSyntaxError(
          ">name- while Cursor is inside an array (use < to leave first): >" + name + "-",
          lineNo);
    }
    if (cur.kind == NodeKind.SCALAR) {
      throw new XaiopSyntaxError(
          ">name- is not valid on a scalar array element: >" + name + "-", lineNo);
    }
    Map<String, Object> obj = (Map<String, Object>) cur.value;
    Object existing = obj.get(name);
    // Align with >name objects: re-enter existing array (append); otherwise create.
    if (existing instanceof List<?> existingList) {
      stack.add(new Frame(NodeKind.ARRAY, existingList, name));
      return;
    }
    ArrayList<Object> next = new ArrayList<>(4);
    obj.put(name, next);
    stack.add(new Frame(NodeKind.ARRAY, next, name));
  }

  @SuppressWarnings("unchecked")
  private void writeContent(String key, Object value) {
    if (phase == Phase.INIT || docKind == DocKind.NONE) {
      // Content at Root without `>` / `-` -> fragment binding(s), not an outer `{}`
      ensureFragmentRoot();
    }
    Frame cur = current();
    if (cur.kind == NodeKind.SCALAR) {
      throw new XaiopSyntaxError(
          "Content is not valid on a scalar array element (use & to delete or . to reset)",
          lineNo);
    }
    if (cur.kind == NodeKind.ARRAY) {
      List<Object> arr = (List<Object>) cur.value;
      if (key.isEmpty()) {
        arr.add(value);
        notePush(arr, null);
        return;
      }
      LinkedHashMap<String, Object> wrapper = new LinkedHashMap<>(4);
      wrapper.put(key, value);
      arr.add(wrapper);
      notePush(arr, null);
      return;
    }
    Map<String, Object> obj = (Map<String, Object>) cur.value;
    if (key.isEmpty()) {
      throw new XaiopSyntaxError(":value scalar Content is only valid at array level", lineNo);
    }
    obj.put(key, value);
  }

  private void locatePath(String path) {
    if (docKind == DocKind.NONE) {
      throw new XaiopSyntaxError("=path before any tree exists", lineNo);
    }
    if (path.isEmpty()) {
      throw new XaiopSyntaxError("empty = path", lineNo);
    }
    if (pathHasTypedSegment(path)) {
      locateTyped(path, splitTypedSegments(path, "="));
      return;
    }
    Object tree = docKind == DocKind.FRAGMENT ? fragmentEntries : root;

    List<Frame> found = fuzzyFind(tree, pathSegments(path));
    if (found == null && compat != null) {
      String trimmed = path.trim();
      String cleared = path.replaceAll("\\s+", "");

      // Retry 1: trim leading/trailing whitespace (e.g. `= siblings` -> `siblings`)
      if (found == null
          && fixEnabled(CompatFixId.locatePathTrim)
          && !trimmed.isEmpty()
          && !trimmed.equals(path)) {
        found = fuzzyFind(tree, pathSegments(trimmed));
      }

      // Retry 2: strip all whitespace (e.g. `=child > inner` -> `child>inner`)
      if (found == null
          && fixEnabled(CompatFixId.locatePathStripSpaces)
          && !cleared.isEmpty()
          && !cleared.equals(path)
          && !cleared.equals(trimmed)) {
        found = fuzzyFind(tree, pathSegments(cleared));
      }

      // Retry 3: `=siblings-` -> locate `siblings` only if that value is an array
      // (LLM reused `>name-` create postfix on `=`). Prefer space-cleared path text.
      if (found == null && fixEnabled(CompatFixId.locatePathArraySuffix)) {
        String forSuffix;
        if (fixEnabled(CompatFixId.locatePathStripSpaces) && !cleared.isEmpty()) {
          forSuffix = cleared;
        } else if (fixEnabled(CompatFixId.locatePathTrim) && !trimmed.isEmpty()) {
          forSuffix = trimmed;
        } else {
          forSuffix = path;
        }
        boolean hasArraySuffix = false;
        for (String s : splitKeepEmpty(forSuffix)) {
          if (s.length() > 1 && s.endsWith("-")) {
            hasArraySuffix = true;
            break;
          }
        }
        if (hasArraySuffix) {
          found = fuzzyFindCompatArrayCreateSuffix(tree, pathSegments(forSuffix));
        }
      }
    }
    if (found == null) {
      throw new XaiopSyntaxError("=path not found: " + path, lineNo);
    }
    stack = new ArrayList<>(found);
    phase = Phase.ACTIVE;
  }

  /**
   * {@code @path} -- exact path from Root (no fuzzy search).
   * Missing segments are <b>created</b> as empty objects in the current document
   * (本相 create-or-enter). Existing object/array at a segment is entered;
   * scalar / wrong-type mid-path is overwritten with {@code {}}.
   */
  @SuppressWarnings("unchecked")
  private void exactEnter(String path) {
    requireNotBroadcast("@");
    if (pathHasTypedSegment(path)) {
      exactTyped(splitTypedSegments(path, "@"));
      return;
    }
    List<String> segments = splitPathSegments(path, lineNo, "@");
    if (docKind == DocKind.NONE) {
      ensureDocumentObjectRoot();
    }
    broadcastStacks = null;

    // Reset Cursor to document Root, then create-or-enter each segment.
    stack = new ArrayList<>();
    if (docKind == DocKind.FRAGMENT) {
      stack.add(new Frame(NodeKind.FRAGMENT, fragmentEntries));
    } else {
      stack.add(new Frame(docKind == DocKind.ARRAY ? NodeKind.ARRAY : NodeKind.OBJECT, root));
    }
    phase = Phase.ACTIVE;

    for (int i = 0; i < segments.size(); i++) {
      String seg = segments.get(i);
      Frame cur = current();
      if (cur.kind == NodeKind.ARRAY) {
        throw new XaiopSyntaxError(
            "@path cannot descend by name while Cursor is inside an array: @" + path, lineNo);
      }
      Map<String, Object> obj = (Map<String, Object>) cur.value;
      Object existing = obj.get(seg);
      boolean isLast = i == segments.size() - 1;

      if (existing instanceof List<?> existingList) {
        if (!isLast) {
          // Need named children further down -- replace array with object.
          LinkedHashMap<String, Object> next = new LinkedHashMap<>();
          obj.put(seg, next);
          stack.add(new Frame(NodeKind.OBJECT, next, seg));
        } else {
          stack.add(new Frame(NodeKind.ARRAY, existingList, seg));
        }
        continue;
      }

      if (existing instanceof Map<?, ?> existingMap) {
        stack.add(new Frame(NodeKind.OBJECT, existingMap, seg));
        continue;
      }

      // Missing or scalar -> create empty object and enter.
      LinkedHashMap<String, Object> next = new LinkedHashMap<>();
      obj.put(seg, next);
      stack.add(new Frame(NodeKind.OBJECT, next, seg));
    }
  }

  /**
   * {@code ?} — array-local element select.
   */
  @SuppressWarnings("unchecked")
  private void selectArrayElement(String raw) {
    requireNotBroadcast("?");
    if (phase == Phase.INIT || docKind == DocKind.NONE || stack.isEmpty()) {
      throw new XaiopSyntaxError("? requires an array Cursor", lineNo);
    }
    Frame cur = current();
    if (cur.kind != NodeKind.ARRAY) {
      throw new XaiopSyntaxError("? requires an array Cursor", lineNo);
    }
    List<Object> arr = (List<Object>) cur.value;
    if (raw.isEmpty()) {
      throw new XaiopSyntaxError("empty ? selector", lineNo);
    }
    boolean all = raw.charAt(0) == '*';
    String rest = all ? raw.substring(1) : raw;
    List<Integer> indices;
    // Range is broadcast even when both ends are the same index.
    boolean forceBroadcast = false;
    if (all) {
      if (rest.isEmpty()) {
        if (arr.isEmpty()) {
          throw new XaiopSyntaxError("? matched no array elements", lineNo);
        }
        indices = new ArrayList<>(arr.size());
        for (int i = 0; i < arr.size(); i++) indices.add(i);
      } else {
        indices = predicateIndices(arr, rest, raw, true);
      }
    } else if (rest.indexOf(':') >= 0) {
      indices = predicateIndices(arr, rest, raw, false);
    } else if ("-1".equals(rest)) {
      if (arr.isEmpty()) {
        throw new XaiopSyntaxError("? matched no array elements", lineNo);
      }
      indices = List.of(arr.size() - 1);
    } else if (isIndexSelector(rest)) {
      int i = indexValue(rest);
      if (i >= arr.size()) {
        throw new XaiopSyntaxError("? index out of range: " + rest, lineNo);
      }
      indices = List.of(i);
    } else {
      int[] range = parseIndexRange(rest);
      if (range != null) {
        if (arr.isEmpty() || range[0] > range[1] || range[1] >= arr.size()) {
          throw new XaiopSyntaxError("? index out of range: " + rest, lineNo);
        }
        indices = new ArrayList<>();
        for (int i = range[0]; i <= range[1]; i++) indices.add(i);
        forceBroadcast = true;
      } else if (rest.startsWith("'")) {
        String addr = rest.substring(1);
        if (!isValidAddress(addr)) {
          throw new XaiopSyntaxError("invalid ? selector: " + Json.stringify(raw), lineNo);
        }
        int idx = addrIndex(arr, addr);
        if (idx < 0) {
          throw new XaiopSyntaxError("? matched no array elements: " + raw, lineNo);
        }
        indices = List.of(idx);
      } else {
        throw new XaiopSyntaxError("invalid ? selector: " + Json.stringify(raw), lineNo);
      }
    }
    boolean broadcast = all || forceBroadcast || indices.size() > 1;
    if (broadcast) {
      broadcastStacks = new ArrayList<>();
      for (int i : indices) {
        List<Frame> st = new ArrayList<>(stack);
        st.add(arrayElementFrame(arr.get(i), i));
        broadcastStacks.add(st);
      }
      stack = new ArrayList<>(broadcastStacks.get(0));
    } else {
      stack.add(arrayElementFrame(arr.get(indices.get(0)), indices.get(0)));
    }
    phase = Phase.ACTIVE;
  }

  @SuppressWarnings("unchecked")
  private void deleteCurrentArrayElement() {
    List<List<Frame>> stacks =
        broadcastStacks != null ? broadcastStacks : List.of(stack);
    List<Object> parentArr = null;
    List<Integer> indices = new ArrayList<>();
    for (List<Frame> st : stacks) {
      if (st.size() < 2) {
        throw new XaiopSyntaxError(
            "bare & deletes the current array element (Cursor is not an array element)",
            lineNo);
      }
      Frame el = st.get(st.size() - 1);
      Frame par = st.get(st.size() - 2);
      if (par.kind != NodeKind.ARRAY) {
        throw new XaiopSyntaxError(
            "bare & deletes the current array element (Cursor is not an array element)",
            lineNo);
      }
      List<Object> arr = (List<Object>) par.value;
      if (parentArr == null) parentArr = arr;
      else if (parentArr != arr) {
        throw new XaiopSyntaxError(
            "bare & broadcast requires every Cursor to be an element of the same array",
            lineNo);
      }
      indices.add(arrayElementIndex(arr, el));
    }
    TreeSet<Integer> uniq = new TreeSet<>(Comparator.reverseOrder());
    uniq.addAll(indices);
    for (int i : uniq) {
      parentArr.remove(i);
      noteRemove(parentArr, i);
    }
    List<Frame> landed = new ArrayList<>(stacks.get(0).subList(0, stacks.get(0).size() - 1));
    broadcastStacks = null;
    stack = landed;
  }

  private static Frame arrayElementFrame(Object el, int index) {
    if (el instanceof List<?>) {
      return new Frame(NodeKind.ARRAY, el, null, index);
    }
    if (el instanceof Map<?, ?>) {
      return new Frame(NodeKind.OBJECT, el, null, index);
    }
    return new Frame(NodeKind.SCALAR, el, null, index);
  }

  private int arrayElementIndex(List<Object> arr, Frame el) {
    int vi = el.viaIndex;
    if (vi >= 0 && vi < arr.size() && arr.get(vi) == el.value) {
      return vi;
    }
    if (el.kind != NodeKind.SCALAR) {
      for (int i = 0; i < arr.size(); i++) {
        if (arr.get(i) == el.value) return i;
      }
    } else if (vi >= 0 && vi < arr.size()) {
      return vi;
    }
    throw new XaiopSyntaxError(
        "bare & deletes the current array element (element is no longer in the parent array)",
        lineNo);
  }

  static boolean isIndexSelector(String s) {
    if (s == null || s.isEmpty()) return false;
    for (int i = 0; i < s.length(); i++) {
      char c = s.charAt(i);
      if (c < '0' || c > '9') return false;
    }
    return !(s.length() > 1 && s.charAt(0) == '0');
  }

  static boolean valuesMatch(Object a, Object b) {
    if (a instanceof Boolean || b instanceof Boolean) {
      return a instanceof Boolean && b instanceof Boolean && a.equals(b);
    }
    if (a instanceof Number && b instanceof Number) {
      return ((Number) a).doubleValue() == ((Number) b).doubleValue();
    }
    return Objects.equals(a, b);
  }

  /**
   * {@code &path} — delete deepest key. Single Cursor: absolute from Root.
   * Broadcast: relative to each Cursor. Does not move Cursor.
   */
  private void deleteAtPath(String path) {
    if (pathHasTypedSegment(path)) {
      deleteTyped(splitTypedSegments(path, "&"));
      return;
    }
    List<String> segments = splitPathSegments(path, lineNo, "&");

    if (broadcastStacks != null) {
      precheckBroadcastDelete(segments);
      runOnCursors(() -> deleteRelative(segments));
      return;
    }

    deleteAbsolute(segments);
  }

  private void precheckBroadcastDelete(List<String> segments) {
    if (broadcastStacks == null) return;
    List<List<Frame>> stacks = broadcastStacks;
    for (int i = 0; i < stacks.size(); i++) {
      stack = new ArrayList<>(stacks.get(i));
      precheckRelativeDelete(segments);
    }
    stack = new ArrayList<>(stacks.get(0));
  }

  /** Absolute delete from document Root (single Cursor). */
  @SuppressWarnings("unchecked")
  private void deleteAbsolute(List<String> segments) {
    if (docKind == DocKind.NONE) {
      return; // no-op: nothing to delete
    }
    if (docKind == DocKind.FRAGMENT) {
      throw new XaiopSyntaxError(
          "&path requires an object document root (fragment root is not allowed)", lineNo);
    }
    if (docKind == DocKind.ARRAY || root instanceof List) {
      throw new XaiopSyntaxError("&path requires an object document root", lineNo);
    }
    Map<String, Object> rootMap = (Map<String, Object>) root;
    deleteFromObject(rootMap, segments);
  }

  /** Relative delete from current Cursor (broadcast). */
  @SuppressWarnings("unchecked")
  private void deleteRelative(List<String> segments) {
    Frame cur = current();
    if (cur.kind != NodeKind.OBJECT && cur.kind != NodeKind.FRAGMENT) {
      throw new XaiopSyntaxError(
          "&path relative delete requires an object Cursor", lineNo);
    }
    Map<String, Object> obj = (Map<String, Object>) cur.value;
    deleteFromObject(obj, segments);
  }

  /**
   * Fail before mutate if relative delete would remove a node on the Cursor chain.
   * Missing target is allowed (no-op) — only chain conflicts error.
   */
  @SuppressWarnings("unchecked")
  private void precheckRelativeDelete(List<String> segments) {
    Frame cur = current();
    if (cur.kind != NodeKind.OBJECT && cur.kind != NodeKind.FRAGMENT) {
      throw new XaiopSyntaxError(
          "&path relative delete requires an object Cursor", lineNo);
    }
    Map<String, Object> obj = (Map<String, Object>) cur.value;
    for (int i = 0; i < segments.size(); i++) {
      String seg = segments.get(i);
      if (obj == null) {
        return;
      }
      if (!obj.containsKey(seg)) {
        return; // no-op
      }
      Object next = obj.get(seg);
      if (i == segments.size() - 1) {
        assertDeleteNotOnCursorChain(next);
        return;
      }
      if (!(next instanceof Map)) {
        return;
      }
      obj = (Map<String, Object>) next;
    }
  }

  @SuppressWarnings("unchecked")
  private void deleteFromObject(Map<String, Object> start, List<String> segments) {
    Map<String, Object> obj = start;
    for (int i = 0; i < segments.size() - 1; i++) {
      String seg = segments.get(i);
      if (obj == null || !obj.containsKey(seg)) {
        return;
      }
      Object next = obj.get(seg);
      if (!(next instanceof Map)) {
        return; // cannot descend further — no-op
      }
      obj = (Map<String, Object>) next;
    }

    String last = segments.get(segments.size() - 1);
    if (obj == null || !obj.containsKey(last)) {
      return; // no-op
    }

    Object target = obj.get(last);
    assertDeleteNotOnCursorChain(target);
    obj.remove(last);
  }

  /**
   * Deleting a value that is the current Cursor node or any ancestor on the stack
   * is a syntax error (all modes).
   */
  private void assertDeleteNotOnCursorChain(Object target) {
    if (target == null || (!(target instanceof Map) && !(target instanceof List))) {
      return; // scalars / null cannot be stack frames
    }
    List<List<Frame>> stacks =
        broadcastStacks != null ? broadcastStacks : List.of(stack);
    for (List<Frame> st : stacks) {
      for (Frame frame : st) {
        if (frame.value == target) {
          throw new XaiopSyntaxError(
              "&path deletes a node on the Cursor chain", lineNo);
        }
      }
    }
  }

  /**
   * Lines to re-enter current Cursor after {@code .} (cover-mode restore).
   * Named object/array keys only; anonymous / array-element frames → error.
   */
  /**
   * Live document root kind for Diff isolation ({@code "object"} / {@code "array"} /
   * {@code "fragment"}), or {@code null} when unset.
   */
  public String docKind() {
    return switch (docKind) {
      case OBJECT -> "object";
      case ARRAY -> "array";
      case FRAGMENT -> "fragment";
      case NONE -> null;
    };
  }

  public List<String> cursorRestoreLines() {
    if (broadcastStacks != null) {
      throw new XaiopSyntaxError(
          "cursor restore is not available while broadcast mode is active", lineNo);
    }
    List<String> lines = new ArrayList<>();
    for (int i = 1; i < stack.size(); i++) {
      Frame frame = stack.get(i);
      String via = frame.viaKey;
      if (via == null || via.isEmpty()) {
        throw new XaiopSyntaxError(
            "cannot restore Cursor after . (anonymous or array-element frame on stack)",
            lineNo);
      }
      if (frame.kind == NodeKind.ARRAY) {
        lines.add(">" + via + "-");
      } else {
        lines.add(">" + via);
      }
    }
    return lines;
  }

  /** One cursor after the lines fed so far. {@code length} is the array length, or -1. */
  public static final class CursorInfo {
    public final List<Object> path;
    public final String kind;
    public final int length;

    public CursorInfo(List<Object> path, String kind, int length) {
      this.path = path;
      this.kind = kind;
      this.length = length;
    }
  }

  /** Identity walk. Fuzzy locate frames omit {@code viaKey}; the child is found on its parent. */
  public List<CursorInfo> cursorInfos() {
    List<List<Frame>> stacks =
        broadcastStacks != null && !broadcastStacks.isEmpty() ? broadcastStacks : List.of(stack);
    if (stacks.size() == 1 && stacks.get(0).isEmpty()) {
      return List.of(new CursorInfo(List.of(), "none", -1));
    }
    List<CursorInfo> out = new ArrayList<>(stacks.size());
    for (List<Frame> st : stacks) out.add(cursorInfo(st));
    return out;
  }

  private CursorInfo cursorInfo(List<Frame> frames) {
    if (frames == null || frames.isEmpty()) {
      return new CursorInfo(List.of(), "none", -1);
    }
    List<Object> path = new ArrayList<>();
    for (int i = 1; i < frames.size(); i++) {
      Frame parent = frames.get(i - 1);
      Frame child = frames.get(i);
      if (parent.kind == NodeKind.ARRAY) {
        @SuppressWarnings("unchecked")
        List<Object> arr = (List<Object>) parent.value;
        int idx = child.viaIndex;
        if (!(idx >= 0 && idx < arr.size() && arr.get(idx) == child.value)) {
          idx = -1;
          if (child.kind != NodeKind.SCALAR) {
            for (int j = 0; j < arr.size(); j++) {
              if (arr.get(j) == child.value) {
                idx = j;
                break;
              }
            }
          }
        }
        if (idx < 0) {
          throw new XaiopSyntaxError("cursor path lost", lineNo);
        }
        path.add(idx);
      } else {
        @SuppressWarnings("unchecked")
        Map<String, Object> obj = (Map<String, Object>) parent.value;
        String key = child.viaKey;
        if (!(key != null && obj.containsKey(key) && obj.get(key) == child.value)) {
          key = null;
          for (Map.Entry<String, Object> e : obj.entrySet()) {
            if (e.getValue() == child.value) {
              key = e.getKey();
              break;
            }
          }
        }
        if (key == null) {
          throw new XaiopSyntaxError("cursor path lost", lineNo);
        }
        path.add(key);
      }
    }
    Frame top = frames.get(frames.size() - 1);
    int length = -1;
    if (top.kind == NodeKind.ARRAY) {
      length = ((List<?>) top.value).size();
    }
    String kind =
        switch (top.kind) {
          case OBJECT -> "object";
          case ARRAY -> "array";
          case FRAGMENT -> "fragment";
          case SCALAR -> "scalar";
        };
    return new CursorInfo(path, kind, length);
  }

  /**
   * {@code !path} -- complete path-fragment matches over the whole tree (outer prune);
   * enter broadcast multi-cursor mode.
   */
  private void broadcastEnter(String path) {
    if (docKind == DocKind.NONE) {
      throw new XaiopSyntaxError("!path before any tree exists", lineNo);
    }
    if (pathHasTypedSegment(path)) {
      broadcastTyped(path, splitTypedSegments(path, "!"));
      return;
    }
    List<String> segments = splitPathSegments(path, lineNo, "!");
    List<List<Frame>> matches = new ArrayList<>();
    Object tree = docKind == DocKind.FRAGMENT ? fragmentEntries : root;
    NodeKind rootKind =
        docKind == DocKind.FRAGMENT
            ? NodeKind.FRAGMENT
            : (tree instanceof List ? NodeKind.ARRAY : NodeKind.OBJECT);
    collectPathMatches(tree, rootKind, segments, matches, new ArrayList<>());
    if (matches.isEmpty()) {
      throw new XaiopSyntaxError("!path no match: " + path, lineNo);
    }
    broadcastStacks = new ArrayList<>();
    for (List<Frame> s : matches) {
      broadcastStacks.add(new ArrayList<>(s));
    }
    stack = new ArrayList<>(broadcastStacks.get(0));
    phase = Phase.ACTIVE;
  }

  // ---------------------------------------------------------------------
  // Static helpers (faithful port of module-level functions in parse.js)
  // ---------------------------------------------------------------------

  /** Splits {@code source} into logical lines (LF / CR / CRLF), dropping trailing empties. */
  static List<String> splitLines(String source) {
    if (source.isEmpty()) return new ArrayList<>(0);
    int n = source.length();
    int nLines = 1;
    for (int i = 0; i < n; i++) {
      char c = source.charAt(i);
      if (c == '\n') {
        nLines++;
      } else if (c == '\r') {
        nLines++;
        if (i + 1 < n && source.charAt(i + 1) == '\n') i++;
      }
    }
    List<String> lines = new ArrayList<>(nLines);
    int start = 0;
    for (int i = 0; i < n; i++) {
      char c = source.charAt(i);
      if (c == '\n') {
        lines.add(source.substring(start, i));
        start = i + 1;
      } else if (c == '\r') {
        lines.add(source.substring(start, i));
        if (i + 1 < n && source.charAt(i + 1) == '\n') {
          start = i + 2;
          i++;
        } else {
          start = i + 1;
        }
      }
    }
    if (start < n) {
      lines.add(source.substring(start));
    }
    // A final newline does not create an extra empty Content record (drop trailing empties).
    while (!lines.isEmpty() && lines.get(lines.size() - 1).isEmpty()) {
      lines.remove(lines.size() - 1);
    }
    return lines;
  }

  /** Public wrapper used by {@code LiveXaiopParser.feedText} to mirror {@code parseSync} splitting. */
  public static List<String> publicSplitLines(String source) {
    return splitLines(source);
  }

  private static String stripBom(String s) {
    return !s.isEmpty() && s.charAt(0) == '\uFEFF' ? s.substring(1) : s;
  }

  /** Compare syntax errors ignoring the {@code line N:} prefix. */
  private static String syntaxErrorKey(XaiopSyntaxError err) {
    String msg = err.getMessage() != null ? err.getMessage() : "";
    return msg.replaceFirst("^line \\d+:\\s*", "");
  }

  private List<String> pathSegments(String path) {
    List<String> segs = splitNonEmpty(path);
    List<String> out = new ArrayList<>(segs.size());
    for (String s : segs) {
      out.add(logicalName(s));
    }
    return out;
  }

  private static void assertName(String name, int lineNo, boolean symbolKeys) {
    if (name == null || name.isEmpty()) {
      throw new XaiopSyntaxError("invalid label name: " + Json.stringify(name), lineNo);
    }
    if (symbolKeys) {
      if (name.indexOf(':') >= 0) {
        throw new XaiopSyntaxError("invalid label name: " + Json.stringify(name), lineNo);
      }
      for (int i = 0; i < name.length(); i++) {
        char c = name.charAt(i);
        if (Character.isWhitespace(c) && c != 0x1F) {
          throw new XaiopSyntaxError("invalid label name: " + Json.stringify(name), lineNo);
        }
      }
      return;
    }
    // STRICT ASCII-oriented pass (same rejects as before: whitespace / : / @ / &).
    for (int i = 0; i < name.length(); i++) {
      char c = name.charAt(i);
      if (c >= 0x80) {
        for (int j = i; j < name.length(); j++) {
          char u = name.charAt(j);
          if (Character.isWhitespace(u)) {
            throw new XaiopSyntaxError("invalid label name: " + Json.stringify(name), lineNo);
          }
        }
        if (name.indexOf(':') >= 0 || name.indexOf('@') >= 0 || name.indexOf('&') >= 0) {
          throw new XaiopSyntaxError("invalid label name: " + Json.stringify(name), lineNo);
        }
        return;
      }
      if (c == ' ' || c == '\t' || c == '\n' || c == '\r' || c == ':' || c == '@' || c == '&') {
        throw new XaiopSyntaxError("invalid label name: " + Json.stringify(name), lineNo);
      }
      if (Character.isWhitespace(c)) {
        throw new XaiopSyntaxError("invalid label name: " + Json.stringify(name), lineNo);
      }
    }
  }

  private List<String> splitPathSegments(String path, int lineNo, String op) {
    if (path == null || path.isEmpty()) {
      throw new XaiopSyntaxError("empty " + op + " path", lineNo);
    }
    boolean invalid = path.charAt(0) == '>' || path.charAt(path.length() - 1) == '>';
    List<String> segments = new ArrayList<>();
    int start = 0;
    int n = path.length();
    for (int i = 0; i < n; i++) {
      if (path.charAt(i) == '>') {
        if (i == start) {
          invalid = true;
          break;
        }
        segments.add(logicalName(path.substring(start, i)));
        start = i + 1;
      }
    }
    if (!invalid) {
      if (start >= n) {
        invalid = true;
      } else {
        segments.add(logicalName(path.substring(start)));
      }
    }
    if (invalid) {
      throw new XaiopSyntaxError("invalid " + op + " path: " + Json.stringify(path), lineNo);
    }
    for (String s : segments) assertName(s, lineNo, symbolKeys);
    return segments;
  }

  /** {@code segments} split on {@code >}, empty pieces filtered out. */
  private static List<String> splitNonEmpty(String path) {
    List<String> out = new ArrayList<>();
    int start = 0;
    int n = path.length();
    for (int i = 0; i < n; i++) {
      if (path.charAt(i) == '>') {
        if (i > start) out.add(path.substring(start, i));
        start = i + 1;
      }
    }
    if (start < n) out.add(path.substring(start));
    return out;
  }

  /** Like {@code String.split(">", -1)} without regex allocation. */
  private static List<String> splitKeepEmpty(String path) {
    List<String> out = new ArrayList<>();
    int start = 0;
    int n = path.length();
    for (int i = 0; i < n; i++) {
      if (path.charAt(i) == '>') {
        out.add(path.substring(start, i));
        start = i + 1;
      }
    }
    out.add(path.substring(start));
    return out;
  }

  /** Follow {@code segments} as consecutive object keys under {@code obj}. */
  @SuppressWarnings("unchecked")
  private static List<Frame> tryExactDescend(
      Map<String, Object> obj, Frame parentFrame, List<Frame> trail, List<String> segments) {
    if (!obj.containsKey(segments.get(0))) return null;
    List<Frame> stack = new ArrayList<>(trail);
    stack.add(parentFrame);
    Object node = obj;
    for (String seg : segments) {
      if (!(node instanceof Map)) {
        return null;
      }
      Map<String, Object> cur = (Map<String, Object>) node;
      if (!cur.containsKey(seg)) return null;
      Object child = cur.get(seg);
      if (!(child instanceof Map) && !(child instanceof List)) return null;
      NodeKind kind = child instanceof List ? NodeKind.ARRAY : NodeKind.OBJECT;
      stack.add(new Frame(kind, child));
      node = child;
    }
    return stack;
  }

  /**
   * Collect all complete path-fragment matches. When a match starts at a child key,
   * that child's subtree is not searched further (outer prune).
   */
  @SuppressWarnings("unchecked")
  private static void collectPathMatches(
      Object node,
      NodeKind nodeKind,
      List<String> segments,
      List<List<Frame>> out,
      List<Frame> trail) {
    if (!(node instanceof Map) && !(node instanceof List)) return;

    if (node instanceof List || nodeKind == NodeKind.ARRAY) {
      List<Object> arr = (List<Object>) node;
      Frame frame = new Frame(NodeKind.ARRAY, arr);
      List<Frame> childTrail = new ArrayList<>(trail);
      childTrail.add(frame);
      for (Object el : arr) {
        if (el instanceof Map || el instanceof List) {
          NodeKind kind = el instanceof List ? NodeKind.ARRAY : NodeKind.OBJECT;
          collectPathMatches(el, kind, segments, out, childTrail);
        }
      }
      return;
    }

    Map<String, Object> obj = (Map<String, Object>) node;
    Frame frame =
        new Frame(nodeKind == NodeKind.FRAGMENT ? NodeKind.FRAGMENT : NodeKind.OBJECT, obj);

    List<Frame> matched = tryExactDescend(obj, frame, trail, segments);
    String startKey = segments.get(0);
    List<Frame> childTrail = new ArrayList<>(trail);
    childTrail.add(frame);
    if (matched != null) {
      out.add(matched);
      for (String key : obj.keySet()) {
        if (key.equals(startKey)) continue;
        Object child = obj.get(key);
        if (child instanceof Map || child instanceof List) {
          NodeKind kind = child instanceof List ? NodeKind.ARRAY : NodeKind.OBJECT;
          collectPathMatches(child, kind, segments, out, childTrail);
        }
      }
      return;
    }

    for (String key : obj.keySet()) {
      Object child = obj.get(key);
      if (child instanceof Map || child instanceof List) {
        NodeKind kind = child instanceof List ? NodeKind.ARRAY : NodeKind.OBJECT;
        collectPathMatches(child, kind, segments, out, childTrail);
      }
    }
  }

  public static Object parseValue(String rawValue) {
    return parseValue(rawValue, null);
  }

  public static Object parseValue(String rawValue, Integer lineNo) {
    if (rawValue.isEmpty()) return rawValue;
    boolean forced = false;
    String payload = rawValue;
    // Forced string: one or more spaces immediately after :
    if (rawValue.charAt(0) == ' ') {
      int i = 1;
      while (i < rawValue.length() && rawValue.charAt(i) == ' ') i++;
      payload = rawValue.substring(i);
      forced = true;
    }
    payload = unescapeContent(payload, lineNo);
    if (forced) return payload;
    if (payload.equals("true")) return Boolean.TRUE;
    if (payload.equals("false")) return Boolean.FALSE;
    if (payload.equals("null")) return null;
    if (payload.isEmpty()) return payload;
    char c0 = payload.charAt(0);
    if (c0 == '+' || c0 == '-' || c0 == '.' || (c0 >= '0' && c0 <= '9')) {
      if (isIntToken(payload)) {
        try {
          long l = Long.parseLong(payload);
          if (l >= Integer.MIN_VALUE && l <= Integer.MAX_VALUE) {
            return (int) l;
          }
          return l;
        } catch (NumberFormatException overflow) {
          return Double.parseDouble(payload);
        }
      }
      if (isFloatToken(payload)) {
        return Double.parseDouble(payload); // IEEE 754 binary64
      }
    }
    return payload;
  }

  /** PROT-CONTENT §4.1 — always-on Content escape ({@code \\} {@code \n} {@code \r}). */
  static String unescapeContent(String payload, Integer lineNo) {
    if (payload.indexOf('\\') < 0) return payload;
    StringBuilder out = new StringBuilder(payload.length());
    for (int i = 0; i < payload.length(); i++) {
      char c = payload.charAt(i);
      if (c != '\\') {
        out.append(c);
        continue;
      }
      if (i + 1 >= payload.length()) {
        throw new XaiopSyntaxError("incomplete Content escape (trailing backslash)", lineNo);
      }
      char n = payload.charAt(i + 1);
      if (n == 'n') {
        out.append('\n');
        i++;
      } else if (n == 'r') {
        out.append('\r');
        i++;
      } else if (n == '\\') {
        out.append('\\');
        i++;
      } else {
        throw new XaiopSyntaxError("unknown Content escape \\" + n, lineNo);
      }
    }
    return out.toString();
  }

  private static boolean isIntToken(String s) {
    if (s.isEmpty()) return false;
    int i = 0;
    if (s.charAt(0) == '-' || s.charAt(0) == '+') i++;
    if (i >= s.length()) return false;
    for (; i < s.length(); i++) {
      char c = s.charAt(i);
      if (c < '0' || c > '9') return false;
    }
    return true;
  }

  /** Float token (PROT-CONTENT §5.2): not int-only; fraction and/or exponent. No Matcher alloc. */
  private static boolean isFloatToken(String s) {
    int n = s.length();
    if (n == 0) return false;
    int i = 0;
    if (s.charAt(0) == '+' || s.charAt(0) == '-') i++;
    if (i >= n) return false;

    boolean sawDigit = false;
    boolean sawDot = false;
    boolean sawExp = false;

    // Leading digits or leading "."
    if (s.charAt(i) == '.') {
      sawDot = true;
      i++;
    }
    while (i < n) {
      char c = s.charAt(i);
      if (c >= '0' && c <= '9') {
        sawDigit = true;
        i++;
        continue;
      }
      if (c == '.' && !sawDot && !sawExp) {
        sawDot = true;
        i++;
        continue;
      }
      if ((c == 'e' || c == 'E') && !sawExp && sawDigit) {
        sawExp = true;
        i++;
        if (i < n && (s.charAt(i) == '+' || s.charAt(i) == '-')) i++;
        int expDigits = 0;
        while (i < n) {
          char d = s.charAt(i);
          if (d < '0' || d > '9') return false;
          expDigits++;
          i++;
        }
        return expDigits > 0 && (sawDot || sawExp);
      }
      return false;
    }
    // Must have digits, and either a fraction or an exponent (int-only rejected by caller first).
    return sawDigit && (sawDot || sawExp);
  }

  private static List<Frame> fuzzyFind(Object node, List<String> segments) {
    return fuzzyFindInner(node, segments, new ArrayList<>(), false);
  }

  /**
   * Compat-only: a segment {@code name-} may match key {@code name} when that value is an array
   * ({@code >} create postfix reused on {@code =}). Never matches object/scalar under the
   * stripped name.
   */
  private static List<Frame> fuzzyFindCompatArrayCreateSuffix(Object node, List<String> segments) {
    return fuzzyFindInner(node, segments, new ArrayList<>(), true);
  }

  @SuppressWarnings("unchecked")
  private static List<Frame> fuzzyFindInner(
      Object node, List<String> segments, List<Frame> trail, boolean allowArrayCreateSuffix) {
    if (segments.isEmpty()) return trail.isEmpty() ? null : new ArrayList<>(trail);
    if (!(node instanceof Map) && !(node instanceof List)) return null;

    if (node instanceof List) {
      List<Object> arr = (List<Object>) node;
      Frame frame = new Frame(NodeKind.ARRAY, arr);
      List<Frame> childTrail = new ArrayList<>(trail);
      childTrail.add(frame);
      for (Object el : arr) {
        List<Frame> hit = fuzzyFindInner(el, segments, childTrail, allowArrayCreateSuffix);
        if (hit != null) return hit;
      }
      return null;
    }

    Map<String, Object> obj = (Map<String, Object>) node;
    Frame frame = new Frame(NodeKind.OBJECT, obj);
    String head = segments.get(0);
    List<String> rest = segments.subList(1, segments.size());

    if (obj.containsKey(head)) {
      List<Frame> hit =
          fuzzyFindTryChild(trail, frame, rest, obj.get(head), allowArrayCreateSuffix);
      if (hit != null) return hit;
    } else if (allowArrayCreateSuffix && head.length() > 1 && head.endsWith("-")) {
      String base = head.substring(0, head.length() - 1);
      Object baseVal = obj.get(base);
      if (obj.containsKey(base) && baseVal instanceof List) {
        List<Frame> hit =
            fuzzyFindTryChild(trail, frame, rest, baseVal, allowArrayCreateSuffix);
        if (hit != null) return hit;
      }
    }

    // fuzzy: search deeper for full segment match
    for (String key : obj.keySet()) {
      Object child = obj.get(key);
      if (child instanceof Map || child instanceof List) {
        List<Frame> childTrail = new ArrayList<>(trail);
        childTrail.add(frame);
        List<Frame> hit = fuzzyFindInner(child, segments, childTrail, allowArrayCreateSuffix);
        if (hit != null) return hit;
      }
    }
    return null;
  }

  private static List<Frame> fuzzyFindTryChild(
      List<Frame> trail, Frame frame, List<String> rest, Object child, boolean allowArrayCreateSuffix) {
    if (rest.isEmpty()) {
      List<Frame> result = new ArrayList<>(trail);
      result.add(frame);
      if (child instanceof Map || child instanceof List) {
        NodeKind kind = child instanceof List ? NodeKind.ARRAY : NodeKind.OBJECT;
        result.add(new Frame(kind, child));
      }
      return result;
    }
    if (child instanceof Map || child instanceof List) {
      List<Frame> childTrail = new ArrayList<>(trail);
      childTrail.add(frame);
      return fuzzyFindInner(child, rest, childTrail, allowArrayCreateSuffix);
    }
    return null;
  }

  // --- protocol 0.8 -------------------------------------------------------

  private boolean cursorsOnArray() {
    List<List<Frame>> stacks = broadcastStacks != null ? broadcastStacks : List.of(stack);
    if (stacks.isEmpty()) return false;
    for (List<Frame> st : stacks) {
      if (st.isEmpty() || st.get(st.size() - 1).kind != NodeKind.ARRAY) return false;
    }
    return true;
  }

  private String addrAt(List<Object> arr, int index) {
    ArrayList<String> list = elemAddrs.get(arr);
    if (list == null || index < 0 || index >= list.size()) return null;
    return list.get(index);
  }

  private int addrIndex(List<Object> arr, String addr) {
    ArrayList<String> list = elemAddrs.get(arr);
    if (list == null) return -1;
    int n = Math.min(list.size(), arr.size());
    for (int i = 0; i < n; i++) {
      if (addr.equals(list.get(i))) return i;
    }
    return -1;
  }

  private void notePush(List<Object> arr, String addr) {
    ArrayList<String> list = elemAddrs.get(arr);
    if (list != null) {
      list.add(addr);
      return;
    }
    if (addr != null) {
      ArrayList<String> created = new ArrayList<>(arr.size());
      for (int i = 0; i < arr.size(); i++) created.add(null);
      created.set(arr.size() - 1, addr);
      elemAddrs.put(arr, created);
    }
  }

  private void noteInsert(List<Object> arr, int index, String addr) {
    ArrayList<String> list = elemAddrs.get(arr);
    if (list == null) {
      if (addr != null) {
        list = new ArrayList<>(arr.size());
        for (int i = 0; i < arr.size(); i++) list.add(null);
        list.set(index, addr);
        elemAddrs.put(arr, list);
      }
    } else {
      list.add(index, addr);
    }
    shiftVia(arr, index, 1);
  }

  private void noteRemove(List<Object> arr, int index) {
    ArrayList<String> list = elemAddrs.get(arr);
    if (list != null && index >= 0 && index < list.size()) list.remove(index);
    shiftVia(arr, index, -1);
  }

  private void shiftVia(List<Object> arr, int index, int delta) {
    List<List<Frame>> stacks = new ArrayList<>();
    IdentityHashMap<List<Frame>, Boolean> seenStack = new IdentityHashMap<>();
    addStack(stacks, seenStack, stack);
    if (broadcastStacks != null) {
      for (List<Frame> st : broadcastStacks) addStack(stacks, seenStack, st);
    }
    IdentityHashMap<Frame, Boolean> seenFrame = new IdentityHashMap<>();
    for (List<Frame> st : stacks) {
      for (int i = 1; i < st.size(); i++) {
        Frame parent = st.get(i - 1);
        Frame fr = st.get(i);
        if (seenFrame.containsKey(fr)) continue;
        if (parent.kind != NodeKind.ARRAY || parent.value != arr) continue;
        if (fr.viaIndex < 0) continue;
        seenFrame.put(fr, Boolean.TRUE);
        if (delta > 0) {
          if (fr.viaIndex >= index) fr.viaIndex += delta;
        } else if (fr.viaIndex > index) {
          fr.viaIndex += delta;
        }
      }
    }
  }

  private static void addStack(
      List<List<Frame>> stacks, IdentityHashMap<List<Frame>, Boolean> seen, List<Frame> st) {
    if (st != null && !seen.containsKey(st)) {
      seen.put(st, Boolean.TRUE);
      stacks.add(st);
    }
  }

  private void appendAddressedObject(String addr) {
    if (!isValidAddress(addr)) {
      throw new XaiopSyntaxError("invalid element address: " + Json.stringify(addr), lineNo);
    }
    List<List<Frame>> stacks = broadcastStacks != null ? broadcastStacks : List.of(stack);
    IdentityHashMap<List<Object>, Integer> counts = new IdentityHashMap<>();
    for (List<Frame> st : stacks) {
      Frame cur = st.isEmpty() ? null : st.get(st.size() - 1);
      if (cur == null || cur.kind != NodeKind.ARRAY) {
        throw new XaiopSyntaxError(">'addr requires an array Cursor", lineNo);
      }
      @SuppressWarnings("unchecked")
      List<Object> arr = (List<Object>) cur.value;
      if (addrIndex(arr, addr) >= 0) {
        throw new XaiopSyntaxError("duplicate element address: " + Json.stringify(addr), lineNo);
      }
      counts.put(arr, counts.getOrDefault(arr, 0) + 1);
    }
    for (int n : counts.values()) {
      if (n > 1) {
        throw new XaiopSyntaxError("duplicate element address: " + Json.stringify(addr), lineNo);
      }
    }
    Op apply =
        () -> {
          @SuppressWarnings("unchecked")
          List<Object> arr = (List<Object>) current().value;
          LinkedHashMap<String, Object> obj = new LinkedHashMap<>();
          arr.add(obj);
          notePush(arr, addr);
          stack.add(new Frame(NodeKind.OBJECT, obj, null, arr.size() - 1));
        };
    if (broadcastStacks == null) apply.run();
    else runOnCursors(apply);
  }

  private void appendAddressedScalar(String line) {
    String body = line.substring(1);
    int sp = body.indexOf(' ');
    if (sp <= 0) {
      throw new XaiopSyntaxError("addressed scalar requires one space after the address", lineNo);
    }
    String addr = body.substring(0, sp);
    if (!isValidAddress(addr)) {
      throw new XaiopSyntaxError("invalid element address: " + Json.stringify(addr), lineNo);
    }
    Object value = parseValue(body.substring(sp + 1), lineNo);
    List<List<Frame>> stacks = broadcastStacks != null ? broadcastStacks : List.of(stack);
    IdentityHashMap<List<Object>, Integer> counts = new IdentityHashMap<>();
    for (List<Frame> st : stacks) {
      Frame cur = st.isEmpty() ? null : st.get(st.size() - 1);
      if (cur == null || cur.kind != NodeKind.ARRAY) {
        throw new XaiopSyntaxError("'addr value requires an array Cursor", lineNo);
      }
      @SuppressWarnings("unchecked")
      List<Object> arr = (List<Object>) cur.value;
      if (addrIndex(arr, addr) >= 0) {
        throw new XaiopSyntaxError("duplicate element address: " + Json.stringify(addr), lineNo);
      }
      counts.put(arr, counts.getOrDefault(arr, 0) + 1);
    }
    for (int n : counts.values()) {
      if (n > 1) {
        throw new XaiopSyntaxError("duplicate element address: " + Json.stringify(addr), lineNo);
      }
    }
    Op apply =
        () -> {
          @SuppressWarnings("unchecked")
          List<Object> arr = (List<Object>) current().value;
          arr.add(value);
          notePush(arr, addr);
        };
    if (broadcastStacks == null) apply.run();
    else runOnCursors(apply);
  }

  @SuppressWarnings("unchecked")
  private void insertEmpty(String line) {
    requireNotBroadcast("+");
    String body = line.substring(1);
    int q = body.indexOf('\'');
    String nStr = q < 0 ? body : body.substring(0, q);
    String addr = q < 0 ? null : body.substring(q + 1);
    if (!isIndexSelector(nStr)) {
      throw new XaiopSyntaxError("invalid insert index: " + Json.stringify(line), lineNo);
    }
    if (addr != null && !isValidAddress(addr)) {
      throw new XaiopSyntaxError("invalid element address: " + Json.stringify(addr), lineNo);
    }
    if (stack.isEmpty() || current().kind != NodeKind.ARRAY) {
      throw new XaiopSyntaxError("+ requires an array Cursor", lineNo);
    }
    List<Object> arr = (List<Object>) current().value;
    int n = indexValue(nStr);
    if (n > arr.size()) {
      throw new XaiopSyntaxError("insert index out of range: " + nStr, lineNo);
    }
    if (addr != null && addrIndex(arr, addr) >= 0) {
      throw new XaiopSyntaxError("duplicate element address: " + Json.stringify(addr), lineNo);
    }
    LinkedHashMap<String, Object> obj = new LinkedHashMap<>();
    arr.add(n, obj);
    noteInsert(arr, n, addr);
    stack.add(new Frame(NodeKind.OBJECT, obj, null, n));
  }

  @SuppressWarnings("unchecked")
  private void renameLabel(String line) {
    requireNotBroadcast("%");
    String body = line.substring(1);
    int gt = body.indexOf('>');
    if (gt <= 0 || gt != body.lastIndexOf('>') || gt == body.length() - 1) {
      throw new XaiopSyntaxError("invalid rename: " + Json.stringify(line), lineNo);
    }
    String oldName = logicalName(body.substring(0, gt));
    String newName = logicalName(body.substring(gt + 1));
    assertName(oldName, lineNo, symbolKeys);
    assertName(newName, lineNo, symbolKeys);
    if (oldName.equals(newName)) {
      throw new XaiopSyntaxError("rename target is the same label", lineNo);
    }
    if (stack.isEmpty()) {
      throw new XaiopSyntaxError("% requires an object or fragment Cursor", lineNo);
    }
    Frame cur = current();
    if (cur.kind != NodeKind.OBJECT && cur.kind != NodeKind.FRAGMENT) {
      throw new XaiopSyntaxError("% requires an object or fragment Cursor", lineNo);
    }
    Map<String, Object> obj = (Map<String, Object>) cur.value;
    if (!obj.containsKey(oldName)) {
      throw new XaiopSyntaxError("rename source missing: " + Json.stringify(oldName), lineNo);
    }
    if (obj.containsKey(newName)) {
      throw new XaiopSyntaxError("rename target exists: " + Json.stringify(newName), lineNo);
    }
    List<Map.Entry<String, Object>> entries = new ArrayList<>(obj.entrySet());
    obj.clear();
    for (Map.Entry<String, Object> entry : entries) {
      obj.put(oldName.equals(entry.getKey()) ? newName : entry.getKey(), entry.getValue());
    }
    List<List<Frame>> stacks = broadcastStacks != null ? broadcastStacks : List.of(stack);
    for (List<Frame> st : stacks) {
      for (int i = 1; i < st.size(); i++) {
        if (st.get(i - 1).value == obj && oldName.equals(st.get(i).viaKey)) {
          st.get(i).viaKey = newName;
        }
      }
    }
  }

  private void moveOrCopy(String line, boolean copy) {
    requireNotBroadcast(copy ? "^" : "~");
    String body = line.substring(1);
    List<String> parts = splitLiteral(body, ">>");
    if (parts.size() != 2 || parts.get(0).isEmpty() || parts.get(1).isEmpty()) {
      throw new XaiopSyntaxError("move/copy requires exactly one >>", lineNo);
    }
    String op = copy ? "^" : "~";
    List<TypedSeg> srcSegs = splitTypedSegments(parts.get(0), op);
    List<TypedSeg> dstSegs = splitTypedSegments(parts.get(1), op);
    Source src = resolveSource(srcSegs);
    MovePlan plan = planDest(dstSegs, src, copy);
    String carried = "index".equals(src.viaMode) ? src.addr : null;
    if (!copy && carried != null) {
      if (!"index".equals(plan.mode)) {
        throw new XaiopSyntaxError("element address requires an array slot", lineNo);
      }
      @SuppressWarnings("unchecked")
      List<Object> destArr = (List<Object>) plan.finalParent;
      int exist = addrIndex(destArr, carried);
      if (exist >= 0 && !(plan.finalParent == src.parent && exist == src.index)) {
        throw new XaiopSyntaxError("duplicate element address: " + Json.stringify(carried), lineNo);
      }
    }
    plan.addr = copy ? null : carried;
    commitMove(src, plan, copy);
  }

  private AbsRoot absRoot() {
    if (docKind != DocKind.OBJECT && docKind != DocKind.ARRAY) {
      throw new XaiopSyntaxError("absolute path requires an object or array document", lineNo);
    }
    return new AbsRoot(root, root instanceof List ? NodeKind.ARRAY : NodeKind.OBJECT);
  }

  @SuppressWarnings("unchecked")
  private Source resolveSource(List<TypedSeg> segments) {
    AbsRoot rootRef = absRoot();
    Object node = rootRef.node;
    NodeKind kind = rootRef.kind;
    Source via = new Source();
    Object parent = null;
    for (int i = 0; i < segments.size(); i++) {
      boolean last = i == segments.size() - 1;
      Resolved resolved = resolveAgainst(segments.get(i), kind);
      if ("addr".equals(resolved.kind) && last) {
        throw new XaiopSyntaxError("move/copy final segment cannot be an address", lineNo);
      }
      if ("index".equals(resolved.kind) || "addr".equals(resolved.kind)) {
        if (kind != NodeKind.ARRAY) {
          throw new XaiopSyntaxError("index requires an array", lineNo);
        }
        List<Object> arr = (List<Object>) node;
        int idx = "index".equals(resolved.kind) ? resolved.index : addrIndex(arr, resolved.addr);
        if (idx < 0 || idx >= arr.size()) {
          throw new XaiopSyntaxError("move/copy source missing", lineNo);
        }
        parent = arr;
        via.viaMode = "index";
        via.index = idx;
        via.addr = addrAt(arr, idx);
        via.key = null;
        node = arr.get(idx);
        kind = jsonKind(node);
        continue;
      }
      if (kind == NodeKind.ARRAY) {
        throw new XaiopSyntaxError("cannot descend a key through an array", lineNo);
      }
      if (kind != NodeKind.OBJECT && kind != NodeKind.FRAGMENT) {
        throw new XaiopSyntaxError("cannot descend through a scalar", lineNo);
      }
      Map<String, Object> obj = (Map<String, Object>) node;
      if (!obj.containsKey(resolved.key)) {
        throw new XaiopSyntaxError("move/copy source missing", lineNo);
      }
      parent = obj;
      via.viaMode = "key";
      via.key = resolved.key;
      via.addr = null;
      via.index = -1;
      node = obj.get(resolved.key);
      kind = jsonKind(node);
    }
    via.parent = parent;
    via.value = node;
    via.kind = kind;
    return via;
  }

  @SuppressWarnings("unchecked")
  private MovePlan planDest(List<TypedSeg> segments, Source src, boolean copy) {
    AbsRoot rootRef = absRoot();
    Object node = rootRef.node;
    NodeKind kind = rootRef.kind;
    MovePlan plan = new MovePlan();
    plan.trail.add(frameForValue(node, null, -1));
    Object block = !copy && src.kind != NodeKind.SCALAR ? src.value : null;
    for (int i = 0; i < segments.size(); i++) {
      boolean last = i == segments.size() - 1;
      touchBlocked(block, node);
      Resolved resolved = resolveAgainst(segments.get(i), kind);
      if (!last && ("index".equals(resolved.kind) || "addr".equals(resolved.kind))) {
        if (kind != NodeKind.ARRAY) {
          throw new XaiopSyntaxError("index requires an array", lineNo);
        }
        List<Object> arr = (List<Object>) node;
        int idx = "index".equals(resolved.kind) ? resolved.index : addrIndex(arr, resolved.addr);
        if (idx < 0 || idx >= arr.size()) {
          throw new XaiopSyntaxError("move/copy path missing", lineNo);
        }
        Object el = arr.get(idx);
        NodeKind ek = jsonKind(el);
        if (ek == NodeKind.SCALAR) {
          throw new XaiopSyntaxError("cannot descend through a scalar", lineNo);
        }
        touchBlocked(block, el);
        plan.trail.add(frameForValue(el, null, idx));
        node = el;
        kind = ek;
        continue;
      }
      if (!last && "key".equals(resolved.kind)) {
        if (kind == NodeKind.ARRAY) {
          throw new XaiopSyntaxError("cannot descend a key through an array", lineNo);
        }
        if (kind != NodeKind.OBJECT && kind != NodeKind.FRAGMENT) {
          throw new XaiopSyntaxError("cannot descend through a scalar", lineNo);
        }
        Map<String, Object> obj = (Map<String, Object>) node;
        if (!obj.containsKey(resolved.key)) {
          LinkedHashMap<String, Object> phantom = new LinkedHashMap<>();
          KeyCreate created = new KeyCreate();
          created.parent = obj;
          created.key = resolved.key;
          created.value = phantom;
          plan.creates.add(created);
          plan.trail.add(new Frame(NodeKind.OBJECT, phantom, resolved.key));
          node = phantom;
          kind = NodeKind.OBJECT;
          continue;
        }
        Object child = obj.get(resolved.key);
        NodeKind ck = jsonKind(child);
        if (ck == NodeKind.SCALAR) {
          throw new XaiopSyntaxError("cannot descend through a scalar", lineNo);
        }
        if (ck == NodeKind.ARRAY) {
          Resolved next = resolveAgainst(segments.get(i + 1), NodeKind.ARRAY);
          if ("key".equals(next.kind)) {
            throw new XaiopSyntaxError("cannot descend a key through an array", lineNo);
          }
          plan.trail.add(new Frame(NodeKind.ARRAY, child, resolved.key));
          node = child;
          kind = NodeKind.ARRAY;
          continue;
        }
        touchBlocked(block, child);
        plan.trail.add(new Frame(NodeKind.OBJECT, child, resolved.key));
        node = child;
        kind = NodeKind.OBJECT;
        continue;
      }
      if ("addr".equals(resolved.kind)) {
        throw new XaiopSyntaxError("move/copy final segment cannot be an address", lineNo);
      }
      if ("index".equals(resolved.kind)) {
        if (kind != NodeKind.ARRAY) {
          throw new XaiopSyntaxError("index requires an array", lineNo);
        }
        List<Object> arr = (List<Object>) node;
        if (resolved.index > arr.size()) {
          throw new XaiopSyntaxError("move/copy index out of range", lineNo);
        }
        plan.finalParent = arr;
        plan.mode = "index";
        plan.index = resolved.index;
        plan.sameArray = false;
        if ("index".equals(src.viaMode) && src.parent == arr) {
          int si = src.index;
          int j = resolved.index;
          if (j == si || j == si + 1) {
            throw new XaiopSyntaxError("move/copy does not change position", lineNo);
          }
          plan.sameArray = true;
        }
        return plan;
      }
      if (kind == NodeKind.ARRAY) {
        throw new XaiopSyntaxError("cannot descend a key through an array", lineNo);
      }
      if (kind != NodeKind.OBJECT && kind != NodeKind.FRAGMENT) {
        throw new XaiopSyntaxError("cannot descend through a scalar", lineNo);
      }
      Map<String, Object> obj = (Map<String, Object>) node;
      if (obj.containsKey(resolved.key)) {
        throw new XaiopSyntaxError("move/copy target exists", lineNo);
      }
      plan.finalParent = obj;
      plan.mode = "key";
      plan.key = resolved.key;
      plan.index = 0;
      plan.sameArray = false;
      return plan;
    }
    throw new XaiopSyntaxError("move/copy path missing", lineNo);
  }

  private void touchBlocked(Object block, Object node) {
    if (block != null
        && node != null
        && (node instanceof Map || node instanceof List)
        && containsNode(block, node)) {
      throw new XaiopSyntaxError("move into own subtree", lineNo);
    }
  }

  @SuppressWarnings("unchecked")
  private void commitMove(Source src, MovePlan plan, boolean copy) {
    Object value = copy ? Json.deepClone(src.value) : src.value;
    String addr = plan.addr;
    if (!copy) {
      if ("key".equals(src.viaMode)) {
        ((Map<String, Object>) src.parent).remove(src.key);
      } else {
        ((List<Object>) src.parent).remove(src.index);
        noteRemove((List<Object>) src.parent, src.index);
      }
    }
    for (KeyCreate created : plan.creates) {
      created.parent.put(created.key, created.value);
    }
    int landed = plan.index;
    if (!copy && plan.sameArray) {
      landed = plan.index > src.index ? plan.index - 1 : plan.index;
      for (int i = 1; i < plan.trail.size(); i++) {
        Frame parent = plan.trail.get(i - 1);
        Frame fr = plan.trail.get(i);
        if (parent.value == src.parent && fr.viaIndex > src.index) fr.viaIndex -= 1;
      }
    }
    if ("key".equals(plan.mode)) {
      ((Map<String, Object>) plan.finalParent).put(plan.key, value);
      NodeKind vk = jsonKind(value);
      stack = new ArrayList<>(plan.trail);
      if (vk != NodeKind.SCALAR) stack.add(frameForValue(value, plan.key, -1));
    } else {
      ((List<Object>) plan.finalParent).add(landed, value);
      noteInsert((List<Object>) plan.finalParent, landed, addr);
      stack = new ArrayList<>(plan.trail);
      stack.add(frameForValue(value, null, landed));
    }
    broadcastStacks = null;
    phase = Phase.ACTIVE;
  }

  private void exactTyped(List<TypedSeg> segments) {
    ExactPlan plan = planExact(segments);
    for (ExactEdit edit : plan.edits) {
      if ("root".equals(edit.op)) {
        root = edit.value;
        docKind = DocKind.OBJECT;
        fragmentEntries = null;
      } else {
        Object prev = edit.obj.get(edit.key);
        if (prev instanceof List<?>) elemAddrs.remove(prev);
        edit.obj.put(edit.key, edit.value);
      }
    }
    broadcastStacks = null;
    stack = plan.trail;
    phase = Phase.ACTIVE;
  }

  @SuppressWarnings("unchecked")
  private ExactPlan planExact(List<TypedSeg> segments) {
    ExactPlan plan = new ExactPlan();
    Object node;
    NodeKind kind;
    if (docKind == DocKind.NONE) {
      Resolved first = resolveAgainst(segments.get(0), NodeKind.OBJECT);
      if ("index".equals(first.kind) || "addr".equals(first.kind)) {
        throw new XaiopSyntaxError("@ index requires an array", lineNo);
      }
      node = new LinkedHashMap<String, Object>();
      kind = NodeKind.OBJECT;
      ExactEdit rootEdit = new ExactEdit();
      rootEdit.op = "root";
      rootEdit.value = node;
      plan.edits.add(rootEdit);
    } else if (docKind == DocKind.FRAGMENT) {
      node = fragmentEntries;
      kind = NodeKind.FRAGMENT;
    } else if (root instanceof List) {
      node = root;
      kind = NodeKind.ARRAY;
    } else {
      node = root;
      kind = NodeKind.OBJECT;
    }
    plan.trail.add(new Frame(kind == NodeKind.FRAGMENT ? NodeKind.FRAGMENT : kind, node));
    for (int i = 0; i < segments.size(); i++) {
      boolean last = i == segments.size() - 1;
      Resolved resolved = resolveAgainst(segments.get(i), kind);
      if ("index".equals(resolved.kind) || "addr".equals(resolved.kind)) {
        if (kind != NodeKind.ARRAY) {
          throw new XaiopSyntaxError("@ index requires an array", lineNo);
        }
        List<Object> arr = (List<Object>) node;
        int idx = "index".equals(resolved.kind) ? resolved.index : addrIndex(arr, resolved.addr);
        if (idx < 0 || idx >= arr.size()) {
          throw new XaiopSyntaxError(
              "addr".equals(resolved.kind) ? "address not found" : "@ index out of range", lineNo);
        }
        Object el = arr.get(idx);
        plan.trail.add(frameForValue(el, null, idx));
        node = el;
        kind = jsonKind(el);
        continue;
      }
      if (kind == NodeKind.ARRAY || kind == NodeKind.SCALAR) {
        throw new XaiopSyntaxError(
            "@path cannot descend by name while Cursor is inside an array", lineNo);
      }
      Map<String, Object> obj = (Map<String, Object>) node;
      String key = resolved.key;
      assertName(key, lineNo, symbolKeys);
      if (!obj.containsKey(key)) {
        if (!last && nextWantsArraySlot(segments.get(i + 1))) {
          throw new XaiopSyntaxError("@ index requires an array", lineNo);
        }
        LinkedHashMap<String, Object> created = new LinkedHashMap<>();
        ExactEdit edit = new ExactEdit();
        edit.op = "set";
        edit.obj = obj;
        edit.key = key;
        edit.value = created;
        plan.edits.add(edit);
        plan.trail.add(new Frame(NodeKind.OBJECT, created, key));
        node = created;
        kind = NodeKind.OBJECT;
        continue;
      }
      Object existing = obj.get(key);
      if (existing instanceof List<?> existingList) {
        if (!last && nextWantsArraySlot(segments.get(i + 1))) {
          plan.trail.add(new Frame(NodeKind.ARRAY, existingList, key));
          node = existingList;
          kind = NodeKind.ARRAY;
          continue;
        }
        if (!last) {
          LinkedHashMap<String, Object> created = new LinkedHashMap<>();
          ExactEdit edit = new ExactEdit();
          edit.op = "set";
          edit.obj = obj;
          edit.key = key;
          edit.value = created;
          plan.edits.add(edit);
          plan.trail.add(new Frame(NodeKind.OBJECT, created, key));
          node = created;
          kind = NodeKind.OBJECT;
          continue;
        }
        plan.trail.add(new Frame(NodeKind.ARRAY, existingList, key));
        node = existingList;
        kind = NodeKind.ARRAY;
        continue;
      }
      if (existing instanceof Map<?, ?> existingMap) {
        plan.trail.add(new Frame(NodeKind.OBJECT, existingMap, key));
        node = existingMap;
        kind = NodeKind.OBJECT;
        continue;
      }
      if (!last && nextWantsArraySlot(segments.get(i + 1))) {
        throw new XaiopSyntaxError("@ index requires an array", lineNo);
      }
      LinkedHashMap<String, Object> created = new LinkedHashMap<>();
      ExactEdit edit = new ExactEdit();
      edit.op = "set";
      edit.obj = obj;
      edit.key = key;
      edit.value = created;
      plan.edits.add(edit);
      plan.trail.add(new Frame(NodeKind.OBJECT, created, key));
      node = created;
      kind = NodeKind.OBJECT;
    }
    return plan;
  }

  private void locateTyped(String path, List<TypedSeg> segments) {
    Object tree = docKind == DocKind.FRAGMENT ? fragmentEntries : root;
    NodeKind rootKind =
        docKind == DocKind.FRAGMENT
            ? NodeKind.FRAGMENT
            : (tree instanceof List ? NodeKind.ARRAY : NodeKind.OBJECT);
    List<Frame> found = fuzzyTyped(tree, rootKind, segments, new ArrayList<>());
    if (found == null) throw new XaiopSyntaxError("=path not found: " + path, lineNo);
    stack = found;
    phase = Phase.ACTIVE;
  }

  private void broadcastTyped(String path, List<TypedSeg> segments) {
    Object tree = docKind == DocKind.FRAGMENT ? fragmentEntries : root;
    NodeKind rootKind =
        docKind == DocKind.FRAGMENT
            ? NodeKind.FRAGMENT
            : (tree instanceof List ? NodeKind.ARRAY : NodeKind.OBJECT);
    List<List<Frame>> matches = new ArrayList<>();
    collectTypedMatches(tree, rootKind, segments, matches, new ArrayList<>());
    if (matches.isEmpty()) throw new XaiopSyntaxError("!path no match: " + path, lineNo);
    broadcastStacks = new ArrayList<>();
    for (List<Frame> match : matches) broadcastStacks.add(new ArrayList<>(match));
    stack = new ArrayList<>(broadcastStacks.get(0));
    phase = Phase.ACTIVE;
  }

  private void deleteTyped(List<TypedSeg> segments) {
    if (broadcastStacks != null) {
      List<List<Frame>> stacks = broadcastStacks;
      List<DeletePlan> plans = new ArrayList<>();
      for (List<Frame> st : stacks) {
        Frame cur = st.isEmpty() ? null : st.get(st.size() - 1);
        if (cur == null
            || (cur.kind != NodeKind.OBJECT
                && cur.kind != NodeKind.FRAGMENT
                && cur.kind != NodeKind.ARRAY)) {
          plans.add(DeletePlan.noop());
          continue;
        }
        plans.add(planDelete(cur.value, cur.kind, segments));
      }
      for (DeletePlan plan : plans) assertDeletePlan(plan);
      applyDeletePlans(plans);
      stack = new ArrayList<>(stacks.get(0));
      return;
    }
    if (docKind == DocKind.NONE) return;
    if (docKind == DocKind.FRAGMENT) {
      throw new XaiopSyntaxError(
          "&path requires an object document root (fragment root is not allowed)", lineNo);
    }
    NodeKind kind = root instanceof List ? NodeKind.ARRAY : NodeKind.OBJECT;
    DeletePlan plan = planDelete(root, kind, segments);
    assertDeletePlan(plan);
    applyDeletePlans(List.of(plan));
  }

  @SuppressWarnings("unchecked")
  private DeletePlan planDelete(Object node, NodeKind kind, List<TypedSeg> segments) {
    for (int i = 0; i < segments.size() - 1; i++) {
      DeleteStep step = deleteStep(node, kind, segments.get(i));
      if (step == null) return DeletePlan.noop();
      node = step.node;
      kind = step.kind;
    }
    Resolved resolved = resolveAgainst(segments.get(segments.size() - 1), kind);
    if ("key".equals(resolved.kind)) {
      if ((kind != NodeKind.OBJECT && kind != NodeKind.FRAGMENT)
          || !(node instanceof Map)
          || !((Map<String, Object>) node).containsKey(resolved.key)) {
        return DeletePlan.noop();
      }
      Map<String, Object> obj = (Map<String, Object>) node;
      return DeletePlan.delKey(obj, resolved.key, obj.get(resolved.key));
    }
    if (kind != NodeKind.ARRAY) return DeletePlan.noop();
    List<Object> arr = (List<Object>) node;
    int idx = "index".equals(resolved.kind) ? resolved.index : addrIndex(arr, resolved.addr);
    if (idx < 0 || idx >= arr.size()) return DeletePlan.noop();
    return DeletePlan.delIndex(arr, idx, arr.get(idx));
  }

  @SuppressWarnings("unchecked")
  private DeleteStep deleteStep(Object node, NodeKind kind, TypedSeg seg) {
    Resolved resolved = resolveAgainst(seg, kind);
    if ("index".equals(resolved.kind) || "addr".equals(resolved.kind)) {
      if (kind != NodeKind.ARRAY) return null;
      List<Object> arr = (List<Object>) node;
      int idx = "index".equals(resolved.kind) ? resolved.index : addrIndex(arr, resolved.addr);
      if (idx < 0 || idx >= arr.size()) return null;
      Object el = arr.get(idx);
      NodeKind ek = jsonKind(el);
      if (ek == NodeKind.SCALAR) return null;
      return new DeleteStep(el, ek);
    }
    if (kind != NodeKind.OBJECT && kind != NodeKind.FRAGMENT) return null;
    Map<String, Object> obj = (Map<String, Object>) node;
    if (!obj.containsKey(resolved.key)) return null;
    Object child = obj.get(resolved.key);
    NodeKind ck = jsonKind(child);
    if (ck == NodeKind.SCALAR) return null;
    return new DeleteStep(child, ck);
  }

  private void assertDeletePlan(DeletePlan plan) {
    if (plan == null || "noop".equals(plan.op)) return;
    if (plan.target instanceof Map || plan.target instanceof List) {
      assertDeleteNotOnCursorChain(plan.target);
      return;
    }
    if (!"delIndex".equals(plan.op)) return;
    List<List<Frame>> stacks = broadcastStacks != null ? broadcastStacks : List.of(stack);
    for (List<Frame> st : stacks) {
      for (int i = 1; i < st.size(); i++) {
        Frame parent = st.get(i - 1);
        Frame fr = st.get(i);
        if (parent.kind == NodeKind.ARRAY && parent.value == plan.arr && fr.viaIndex == plan.index) {
          throw new XaiopSyntaxError("&path deletes a node on the Cursor chain", lineNo);
        }
      }
    }
  }

  private void applyDeletePlans(List<DeletePlan> plans) {
    List<DeletePlan> dels = new ArrayList<>();
    for (DeletePlan plan : plans) {
      if (plan == null || "noop".equals(plan.op)) continue;
      boolean dup = false;
      for (DeletePlan other : dels) {
        if ("delKey".equals(plan.op)
            && "delKey".equals(other.op)
            && other.obj == plan.obj
            && other.key.equals(plan.key)) dup = true;
        if ("delIndex".equals(plan.op)
            && "delIndex".equals(other.op)
            && other.arr == plan.arr
            && other.index == plan.index) dup = true;
      }
      if (!dup) dels.add(plan);
    }
    dels.sort(
        (a, b) -> {
          if ("delIndex".equals(a.op) && "delIndex".equals(b.op) && a.arr == b.arr) {
            return Integer.compare(b.index, a.index);
          }
          return 0;
        });
    for (DeletePlan plan : dels) {
      if ("delKey".equals(plan.op)) plan.obj.remove(plan.key);
      else {
        plan.arr.remove(plan.index);
        noteRemove(plan.arr, plan.index);
      }
    }
  }

  private List<Integer> predicateIndices(List<Object> arr, String rest, String raw, boolean all) {
    int colon = rest.indexOf(':');
    if (colon < 0) {
      throw new XaiopSyntaxError("invalid ? selector: " + Json.stringify(raw), lineNo);
    }
    String key = logicalName(rest.substring(0, colon));
    if (key.isEmpty()) throw new XaiopSyntaxError("empty ? predicate key", lineNo);
    assertName(key, lineNo, symbolKeys);
    Object want = parseValue(rest.substring(colon + 1), lineNo);
    List<Integer> indices = new ArrayList<>();
    for (int i = 0; i < arr.size(); i++) {
      Object el = arr.get(i);
      if (el instanceof Map<?, ?> map && map.containsKey(key) && valuesMatch(map.get(key), want)) {
        indices.add(i);
        if (!all) break;
      }
    }
    if (indices.isEmpty()) {
      throw new XaiopSyntaxError("? matched no array elements: " + raw, lineNo);
    }
    return indices;
  }

  private boolean pathHasTypedSegment(String path) {
    if (path == null || path.isEmpty()) return false;
    for (String raw : splitKeepEmpty(path)) {
      if (raw.isEmpty()) continue;
      if (symbolKeys && raw.charAt(0) == '\u001f') continue;
      char c = raw.charAt(0);
      if (c == '?' || c == '\'') return true;
    }
    return false;
  }

  private List<TypedSeg> splitTypedSegments(String path, String op) {
    if (path == null || path.isEmpty()) {
      throw new XaiopSyntaxError("empty " + op + " path", lineNo);
    }
    if (path.contains(">>")
        || path.charAt(0) == '>'
        || path.charAt(path.length() - 1) == '>'
        || splitKeepEmpty(path).stream().anyMatch(String::isEmpty)) {
      throw new XaiopSyntaxError("invalid " + op + " path: " + Json.stringify(path), lineNo);
    }
    List<TypedSeg> out = new ArrayList<>();
    for (String raw : splitKeepEmpty(path)) out.add(classifyTypedSegment(raw, op));
    return out;
  }

  private TypedSeg classifyTypedSegment(String raw, String op) {
    if (symbolKeys && !raw.isEmpty() && raw.charAt(0) == '\u001f') {
      String key = raw.substring(1);
      assertName(key, lineNo, true);
      return TypedSeg.key(key);
    }
    if (!raw.isEmpty() && raw.charAt(0) == '?') {
      String rest = raw.substring(1);
      if (!isIndexSelector(rest)) {
        throw new XaiopSyntaxError(
            "invalid " + op + " path segment: " + Json.stringify(raw), lineNo);
      }
      return TypedSeg.index(indexValue(rest));
    }
    if (!raw.isEmpty() && raw.charAt(0) == '\'') return TypedSeg.quoted(raw);
    assertName(raw, lineNo, symbolKeys);
    return TypedSeg.key(raw);
  }

  private Resolved resolveAgainst(TypedSeg seg, NodeKind parentKind) {
    if ("index".equals(seg.kind)) return Resolved.index(seg.index);
    if ("quoted".equals(seg.kind)) {
      String addr = seg.text.substring(1);
      if (parentKind == NodeKind.ARRAY && isValidAddress(addr)) return Resolved.addr(addr);
      return Resolved.key(seg.text);
    }
    return Resolved.key(seg.key);
  }

  private static boolean nextWantsArraySlot(TypedSeg seg) {
    if (seg == null) return false;
    if ("index".equals(seg.kind)) return true;
    return "quoted".equals(seg.kind) && isValidAddress(seg.text.substring(1));
  }

  private static boolean containsNode(Object root, Object target) {
    if (root == target) return true;
    if (root instanceof List<?> list) {
      for (Object item : list) {
        if (containsNode(item, target)) return true;
      }
      return false;
    }
    if (root instanceof Map<?, ?> map) {
      for (Object item : map.values()) {
        if (containsNode(item, target)) return true;
      }
    }
    return false;
  }

  private static List<Frame> trailWith(List<Frame> trail, Frame frame) {
    if (!trail.isEmpty()) {
      Frame last = trail.get(trail.size() - 1);
      if (last.value == frame.value && last.kind == frame.kind) return trail;
    }
    List<Frame> out = new ArrayList<>(trail);
    out.add(frame);
    return out;
  }

  @SuppressWarnings("unchecked")
  private List<Frame> fuzzyTyped(
      Object node, NodeKind nodeKind, List<TypedSeg> segments, List<Frame> trail) {
    if (segments.isEmpty()) return trail.isEmpty() ? null : new ArrayList<>(trail);
    TypedSeg head = segments.get(0);
    List<TypedSeg> rest = segments.subList(1, segments.size());
    Resolved resolvedHead = resolveAgainst(head, nodeKind);
    if ("index".equals(resolvedHead.kind) || "addr".equals(resolvedHead.kind)) {
      if (nodeKind != NodeKind.ARRAY) {
        throw new XaiopSyntaxError("= index requires an array", lineNo);
      }
      List<Object> arr = (List<Object>) node;
      int idx =
          "index".equals(resolvedHead.kind)
              ? resolvedHead.index
              : addrIndex(arr, resolvedHead.addr);
      if (idx < 0 || idx >= arr.size()) {
        throw new XaiopSyntaxError("= index out of range", lineNo);
      }
      Object el = arr.get(idx);
      List<Frame> base = trailWith(trail, new Frame(NodeKind.ARRAY, node));
      Frame elFrame = frameForValue(el, null, idx);
      if (rest.isEmpty()) {
        List<Frame> out = new ArrayList<>(base);
        out.add(elFrame);
        return out;
      }
      NodeKind ek = jsonKind(el);
      if (ek == NodeKind.SCALAR) {
        throw new XaiopSyntaxError("= index requires an array", lineNo);
      }
      List<Frame> next = new ArrayList<>(base);
      next.add(elFrame);
      return fuzzyTyped(el, ek, rest, next);
    }
    if (nodeKind == NodeKind.ARRAY || node instanceof List) {
      Frame frame = new Frame(NodeKind.ARRAY, node);
      List<Object> arr = (List<Object>) node;
      for (Object el : arr) {
        if (el instanceof Map || el instanceof List) {
          List<Frame> hit = fuzzyTyped(el, jsonKind(el), segments, trailWith(trail, frame));
          if (hit != null) return hit;
        }
      }
      return null;
    }
    if (!(node instanceof Map)) return null;
    Map<String, Object> obj = (Map<String, Object>) node;
    String key = resolvedHead.key;
    Frame frame =
        new Frame(nodeKind == NodeKind.FRAGMENT ? NodeKind.FRAGMENT : NodeKind.OBJECT, obj);
    List<Frame> nextTrail = trailWith(trail, frame);
    if (obj.containsKey(key)) {
      Object child = obj.get(key);
      NodeKind ck = jsonKind(child);
      if (rest.isEmpty()) {
        if (ck == NodeKind.OBJECT || ck == NodeKind.ARRAY) {
          List<Frame> out = new ArrayList<>(nextTrail);
          out.add(new Frame(ck, child, key));
          return out;
        }
        return new ArrayList<>(nextTrail);
      }
      if (ck == NodeKind.OBJECT || ck == NodeKind.ARRAY) {
        List<Frame> deeper = new ArrayList<>(nextTrail);
        deeper.add(new Frame(ck, child, key));
        List<Frame> hit = fuzzyTyped(child, ck, rest, deeper);
        if (hit != null) return hit;
      }
    }
    for (Object child : obj.values()) {
      if (child instanceof Map || child instanceof List) {
        List<Frame> hit = fuzzyTyped(child, jsonKind(child), segments, nextTrail);
        if (hit != null) return hit;
      }
    }
    return null;
  }

  @SuppressWarnings("unchecked")
  private List<Frame> tryExactTyped(Frame parentFrame, List<Frame> trail, List<TypedSeg> segments) {
    List<Frame> out = new ArrayList<>(trail);
    out.add(parentFrame);
    Object node = parentFrame.value;
    NodeKind kind = parentFrame.kind;
    for (int i = 0; i < segments.size(); i++) {
      boolean last = i == segments.size() - 1;
      Resolved resolved = resolveAgainst(segments.get(i), kind);
      if ("index".equals(resolved.kind) || "addr".equals(resolved.kind)) {
        if (kind != NodeKind.ARRAY) return null;
        List<Object> arr = (List<Object>) node;
        int idx = "index".equals(resolved.kind) ? resolved.index : addrIndex(arr, resolved.addr);
        if (idx < 0 || idx >= arr.size()) return null;
        Object el = arr.get(idx);
        out.add(frameForValue(el, null, idx));
        if (last) return out;
        NodeKind ek = jsonKind(el);
        if (ek == NodeKind.SCALAR) return null;
        node = el;
        kind = ek;
        continue;
      }
      if (kind != NodeKind.OBJECT && kind != NodeKind.FRAGMENT) return null;
      Map<String, Object> map = (Map<String, Object>) node;
      if (!map.containsKey(resolved.key)) return null;
      Object child = map.get(resolved.key);
      NodeKind ck = jsonKind(child);
      if (last) {
        if (ck == NodeKind.SCALAR) return null;
        out.add(new Frame(ck, child, resolved.key));
        return out;
      }
      if (ck == NodeKind.SCALAR) return null;
      out.add(new Frame(ck, child, resolved.key));
      node = child;
      kind = ck;
    }
    return out;
  }

  @SuppressWarnings("unchecked")
  private void collectTypedMatches(
      Object node,
      NodeKind nodeKind,
      List<TypedSeg> segments,
      List<List<Frame>> out,
      List<Frame> trail) {
    if (!(node instanceof Map) && !(node instanceof List)) return;
    if (node instanceof List || nodeKind == NodeKind.ARRAY) {
      Frame frame = new Frame(NodeKind.ARRAY, node);
      TypedSeg head = segments.get(0);
      boolean headIsSlot =
          "index".equals(head.kind)
              || ("quoted".equals(head.kind) && isValidAddress(head.text.substring(1)));
      if (headIsSlot) {
        List<Frame> hit = tryExactTyped(frame, trail, segments);
        if (hit != null) out.add(hit);
      }
      List<Frame> childTrail = new ArrayList<>(trail);
      childTrail.add(frame);
      for (Object el : (List<Object>) node) {
        if (el instanceof Map || el instanceof List) {
          collectTypedMatches(el, jsonKind(el), segments, out, childTrail);
        }
      }
      return;
    }
    Map<String, Object> obj = (Map<String, Object>) node;
    Frame frame =
        new Frame(nodeKind == NodeKind.FRAGMENT ? NodeKind.FRAGMENT : NodeKind.OBJECT, obj);
    TypedSeg head = segments.get(0);
    String startKey =
        "key".equals(head.kind) ? head.key : "quoted".equals(head.kind) ? head.text : null;
    List<Frame> matched =
        startKey != null && obj.containsKey(startKey) ? tryExactTyped(frame, trail, segments) : null;
    List<Frame> childTrail = new ArrayList<>(trail);
    childTrail.add(frame);
    if (matched != null) {
      out.add(matched);
      for (Map.Entry<String, Object> entry : obj.entrySet()) {
        if (entry.getKey().equals(startKey)) continue;
        Object child = entry.getValue();
        if (child instanceof Map || child instanceof List) {
          collectTypedMatches(child, jsonKind(child), segments, out, childTrail);
        }
      }
      return;
    }
    for (Object child : obj.values()) {
      if (child instanceof Map || child instanceof List) {
        collectTypedMatches(child, jsonKind(child), segments, out, childTrail);
      }
    }
  }

  private static int indexValue(String s) {
    try {
      if (s.length() > 18) return Integer.MAX_VALUE;
      long n = Long.parseLong(s);
      if (n < 0 || n > Integer.MAX_VALUE) return Integer.MAX_VALUE;
      return (int) n;
    } catch (NumberFormatException e) {
      return Integer.MAX_VALUE;
    }
  }

  private static int[] parseIndexRange(String raw) {
    int dots = raw.indexOf("..");
    if (dots <= 0) return null;
    if (raw.indexOf("..", dots + 2) >= 0) return null;
    String a = raw.substring(0, dots);
    String b = raw.substring(dots + 2);
    if (!isIndexSelector(a) || !isIndexSelector(b)) return null;
    return new int[] {indexValue(a), indexValue(b)};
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

  private static NodeKind jsonKind(Object value) {
    if (value instanceof List<?>) return NodeKind.ARRAY;
    if (value instanceof Map<?, ?>) return NodeKind.OBJECT;
    return NodeKind.SCALAR;
  }

  private static Frame frameForValue(Object value, String viaKey, int viaIndex) {
    return new Frame(jsonKind(value), value, viaKey, viaIndex);
  }

  private static List<String> splitLiteral(String s, String sep) {
    List<String> out = new ArrayList<>();
    int start = 0;
    int at;
    while ((at = s.indexOf(sep, start)) >= 0) {
      out.add(s.substring(start, at));
      start = at + sep.length();
    }
    out.add(s.substring(start));
    return out;
  }

  private static final class TypedSeg {
    final String kind;
    final String key;
    final int index;
    final String text;

    private TypedSeg(String kind, String key, int index, String text) {
      this.kind = kind;
      this.key = key;
      this.index = index;
      this.text = text;
    }

    static TypedSeg key(String key) {
      return new TypedSeg("key", key, -1, null);
    }

    static TypedSeg index(int index) {
      return new TypedSeg("index", null, index, null);
    }

    static TypedSeg quoted(String text) {
      return new TypedSeg("quoted", null, -1, text);
    }
  }

  private static final class Resolved {
    final String kind;
    final String key;
    final int index;
    final String addr;

    private Resolved(String kind, String key, int index, String addr) {
      this.kind = kind;
      this.key = key;
      this.index = index;
      this.addr = addr;
    }

    static Resolved key(String key) {
      return new Resolved("key", key, -1, null);
    }

    static Resolved index(int index) {
      return new Resolved("index", null, index, null);
    }

    static Resolved addr(String addr) {
      return new Resolved("addr", null, -1, addr);
    }
  }

  private static final class Source {
    Object parent;
    String viaMode;
    String key;
    int index = -1;
    String addr;
    Object value;
    NodeKind kind;
  }

  private static final class KeyCreate {
    Map<String, Object> parent;
    String key;
    Map<String, Object> value;
  }

  private static final class MovePlan {
    final List<KeyCreate> creates = new ArrayList<>();
    final List<Frame> trail = new ArrayList<>();
    Object finalParent;
    String mode;
    int index;
    String key;
    boolean sameArray;
    String addr;
  }

  private static final class AbsRoot {
    final Object node;
    final NodeKind kind;

    AbsRoot(Object node, NodeKind kind) {
      this.node = node;
      this.kind = kind;
    }
  }

  private static final class ExactEdit {
    String op;
    Object value;
    Map<String, Object> obj;
    String key;
  }

  private static final class ExactPlan {
    final List<ExactEdit> edits = new ArrayList<>();
    final List<Frame> trail = new ArrayList<>();
  }

  private static final class DeletePlan {
    final String op;
    final Map<String, Object> obj;
    final String key;
    final List<Object> arr;
    final int index;
    final Object target;

    private DeletePlan(
        String op, Map<String, Object> obj, String key, List<Object> arr, int index, Object target) {
      this.op = op;
      this.obj = obj;
      this.key = key;
      this.arr = arr;
      this.index = index;
      this.target = target;
    }

    static DeletePlan noop() {
      return new DeletePlan("noop", null, null, null, -1, null);
    }

    static DeletePlan delKey(Map<String, Object> obj, String key, Object target) {
      return new DeletePlan("delKey", obj, key, null, -1, target);
    }

    static DeletePlan delIndex(List<Object> arr, int index, Object target) {
      return new DeletePlan("delIndex", null, null, arr, index, target);
    }
  }

  private static final class DeleteStep {
    final Object node;
    final NodeKind kind;

    DeleteStep(Object node, NodeKind kind) {
      this.node = node;
      this.kind = kind;
    }
  }
}
