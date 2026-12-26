package io.xaiop;

import io.xaiop.internal.Parser;
import io.xaiop.types.CanonicalType;
import io.xaiop.types.Types;
import java.nio.ByteBuffer;
import java.nio.CharBuffer;
import java.nio.charset.CharacterCodingException;
import java.nio.charset.CharsetDecoder;
import java.nio.charset.CoderResult;
import java.nio.charset.StandardCharsets;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.Objects;
import java.util.concurrent.CompletionStage;
import java.util.concurrent.Future;
import java.util.function.BiConsumer;
import java.util.function.BiFunction;
import java.util.function.Consumer;
import java.util.function.Predicate;
import java.util.function.Supplier;

/**
 * Synchronous phase subscriptions on a strict XAIOP 0.8 document stream.
 * A selector is used from one thread at a time and callbacks cannot reenter it.
 */
public final class XaiopSelector {
  public enum Operators { ALL, DATA }
  public enum Take { ALL, FIRST }
  public enum Boundary { DOT, EOF }

  public record Options(Operators operators, boolean symbolKeys) {
    public Options {
      Objects.requireNonNull(operators, "operators");
    }
  }

  /** Path and one-based phase/line of the committed boundary. */
  public record Context(List<Object> path, int phase, int line, Boundary boundary) {
    public Context {
      path = List.copyOf(path);
    }
  }

  /** Subscription settings. Changes to this builder after registration have no effect. */
  public static final class SubscriptionOptions<T> {
    private final BiConsumer<? super T, Context> onValue;
    private final BiFunction<Object, Context, ? extends T> mapper;
    private List<?> types;
    private Take take = Take.ALL;
    private boolean verifyConstant;
    private Consumer<Context> onMissing;
    private Consumer<XaiopSelectorError> onError;

    private SubscriptionOptions(BiFunction<Object, Context, ? extends T> mapper,
        BiConsumer<? super T, Context> onValue) {
      this.mapper = mapper;
      this.onValue = Objects.requireNonNull(onValue, "onValue");
    }

    public static SubscriptionOptions<Object> of(BiConsumer<Object, Context> onValue) {
      return new SubscriptionOptions<>((value, context) -> value, onValue);
    }

    public static <T> SubscriptionOptions<T> mapped(BiFunction<Object, Context, ? extends T> mapper,
        BiConsumer<? super T, Context> onValue) {
      return new SubscriptionOptions<>(Objects.requireNonNull(mapper, "mapper"), onValue);
    }

    /** A surface type expression, or the selector aliases {@code boolean} and {@code number}. */
    public SubscriptionOptions<T> type(String type) {
      return type(List.of(type));
    }

    public SubscriptionOptions<T> type(CanonicalType type) {
      return type(List.of(type));
    }

    /** A non-empty union of surface strings and/or canonical types. */
    public SubscriptionOptions<T> type(List<?> types) {
      this.types = List.copyOf(types);
      return this;
    }

    public SubscriptionOptions<T> take(Take take) {
      this.take = Objects.requireNonNull(take, "take");
      return this;
    }

    public SubscriptionOptions<T> constantVerify() {
      verifyConstant = true;
      return this;
    }

    public SubscriptionOptions<T> onMissing(Consumer<Context> callback) {
      onMissing = Objects.requireNonNull(callback, "onMissing");
      return this;
    }

    public SubscriptionOptions<T> onError(Consumer<XaiopSelectorError> callback) {
      onError = Objects.requireNonNull(callback, "onError");
      return this;
    }
  }

  private static final class Subscription<T> {
    final List<Object> path;
    final SelectorData.Plan[] plan;
    final Predicate<Object> accepts;
    final Take take;
    final boolean verifyConstant;
    final BiFunction<Object, Context, ? extends T> mapper;
    final BiConsumer<? super T, Context> onValue;
    final Consumer<Context> onMissing;
    final Consumer<XaiopSelectorError> onError;
    boolean present;
    boolean done;
    Object baseline;

    Subscription(List<Object> path, SelectorData.Plan[] plan, Predicate<Object> accepts,
        SubscriptionOptions<T> options) {
      this.path = path;
      this.plan = plan;
      this.accepts = accepts;
      take = options.take;
      verifyConstant = options.verifyConstant;
      mapper = options.mapper;
      onValue = options.onValue;
      onMissing = options.onMissing;
      onError = options.onError;
    }
  }

  private enum Input { TEXT, BYTES }
  private enum LineState { START, RAW, HEAD, VALUE, SKIP, ANNOTATION }

  static final Object MISSING = new Object();
  private static final long MAX_SAFE_INDEX = 9007199254740991L;
  private static final int UTF8_WINDOW = 16 * 1024;

  private final List<Subscription<?>> subscriptions = new ArrayList<>();
  private Parser live;
  private SelectorData data;
  private CharsetDecoder decoder;
  private ByteBuffer bytes;
  private CharBuffer chars;
  private Input input;
  private boolean busy;
  private boolean closed;
  private int line;
  private int phase;
  private boolean dirty;
  private boolean started;
  private boolean emptyLine;
  private boolean skipLf;
  private boolean holdSlash;
  private LineState state = LineState.START;
  private StringBuilder parts;

  public XaiopSelector() {
    this(new Options(Operators.ALL, false));
  }

  public XaiopSelector(Options options) {
    Objects.requireNonNull(options, "options");
    if (options.operators() == Operators.ALL) live = Parser.createLive(null, options.symbolKeys());
    else data = new SelectorData(options.symbolKeys());
  }

  /** Register before the first non-empty push. Strings are keys; integral indexes are array slots. */
  public <T> XaiopSelector subscribe(List<?> path, SubscriptionOptions<T> options) {
    guard();
    if (input != null) throw new IllegalArgumentException("register subscriptions before feeding the stream");
    Objects.requireNonNull(path, "path");
    Objects.requireNonNull(options, "options");
    if (options.verifyConstant && options.take == Take.FIRST) {
      throw new IllegalArgumentException("constant verification cannot be combined with Take.FIRST");
    }
    List<Object> steps = new ArrayList<>(path.size());
    for (Object part : path) {
      if (part instanceof String) {
        steps.add(part);
      } else if (part instanceof Byte || part instanceof Short || part instanceof Integer || part instanceof Long) {
        long index = ((Number) part).longValue();
        if (index < 0 || index > MAX_SAFE_INDEX) throw invalidIndex();
        steps.add(indexPart(index));
      } else {
        throw invalidIndex();
      }
    }
    List<Object> selection = List.copyOf(steps);
    Predicate<Object> accepts = typeMatcher(options.types);
    SelectorData.Plan[] plan = data == null ? null : data.subscribe(selection);
    subscriptions.add(new Subscription<>(selection, plan, accepts, options));
    return this;
  }

  static Number indexPart(long index) {
    if (index <= Integer.MAX_VALUE) return Integer.valueOf((int) index);
    return Long.valueOf(index);
  }

  private static IllegalArgumentException invalidIndex() {
    return new IllegalArgumentException("subscription paths require string keys or non-negative safe integer indexes");
  }

  private static Predicate<Object> typeMatcher(List<?> types) {
    if (types == null) return null;
    if (types.isEmpty()) throw new IllegalArgumentException("subscription type union must not be empty");
    List<Predicate<Object>> matchers = new ArrayList<>(types.size());
    for (Object type : types) {
      if ("number".equals(type)) {
        matchers.add(value -> value instanceof Number number && Double.isFinite(number.doubleValue()));
      } else {
        if (!(type instanceof String) && !(type instanceof CanonicalType)) {
          throw new IllegalArgumentException("expected a surface string or canonical type");
        }
        CanonicalType expected = Types.canonicalizeType("boolean".equals(type) ? "bool" : type);
        matchers.add(value -> Types.valueMatchesType(value, expected));
      }
    }
    if (matchers.size() == 1) return matchers.get(0);
    return value -> {
      for (Predicate<Object> matcher : matchers) if (matcher.test(value)) return true;
      return false;
    };
  }

  public XaiopSelector push(String chunk) {
    guard();
    if (Objects.requireNonNull(chunk, "chunk").isEmpty()) return this;
    startInput(Input.TEXT);
    try {
      scan(chunk);
    } catch (RuntimeException | Error failure) {
      close();
      throw failure;
    } finally {
      busy = false;
    }
    return this;
  }

  public XaiopSelector push(byte[] chunk) {
    guard();
    return push(chunk, 0, Objects.requireNonNull(chunk, "chunk").length);
  }

  /** Feed a range of a UTF-8 byte array. Only one bounded decoding window is staged at a time. */
  public XaiopSelector push(byte[] chunk, int offset, int length) {
    guard();
    Objects.checkFromIndexSize(offset, length, Objects.requireNonNull(chunk, "chunk").length);
    if (length == 0) return this;
    startInput(Input.BYTES);
    try {
      if (decoder == null) {
        decoder = StandardCharsets.UTF_8.newDecoder(); // REPORT malformed and unmappable input.
        bytes = ByteBuffer.allocate(UTF8_WINDOW + 3); // At most 3 bytes remain from the previous decode.
        chars = CharBuffer.allocate(bytes.capacity());
      }
      int end = offset + length;
      while (offset < end) {
        int take = Math.min(UTF8_WINDOW, end - offset);
        bytes.put(chunk, offset, take);
        decode(false);
        offset += take;
      }
    } catch (RuntimeException | Error failure) {
      close();
      throw failure;
    } finally {
      busy = false;
    }
    return this;
  }

  /** Commit a pending final phase and close the selector. */
  public XaiopSelector finish() {
    guard();
    busy = true;
    try {
      if (decoder != null) decode(true);
      if (started) endLine("");
      if (dirty) publish(Boundary.EOF);
    } finally {
      close();
      busy = false;
    }
    return this;
  }

  private void guard() {
    if (busy) throw new XaiopSelectorError("busy", "reentrant selector call", line);
    if (closed) throw new XaiopSelectorError("closed", "selector is closed", line);
  }

  private void startInput(Input format) {
    if (input != null && input != format) {
      throw new IllegalArgumentException("use either strings or UTF-8 bytes for a selector stream");
    }
    input = format;
    busy = true;
  }

  private void close() {
    closed = true;
    live = null;
    data = null;
    decoder = null;
    bytes = null;
    chars = null;
    parts = null;
    subscriptions.clear();
  }

  private void decode(boolean end) {
    bytes.flip();
    chars.clear();
    CoderResult result = decoder.decode(bytes, chars, end);
    try {
      if (result.isError()) result.throwException();
      // The JDK waits for a third byte before rejecting surrogate code points. Two bytes
      // already establish malformed UTF-8; reject this window before publishing its prefix.
      int pending = bytes.position();
      if (bytes.remaining() >= 2 && bytes.get(pending) == (byte) 0xed
          && (bytes.get(pending + 1) & 0xe0) == 0xa0) {
        CoderResult.malformedForLength(2).throwException();
      }
      if (end) decoder.flush(chars);
    } catch (CharacterCodingException cause) {
      // Do not feed the valid prefix of a malformed window.
      throw new XaiopSelectorError("utf8", "invalid or incomplete UTF-8", line + 1, cause);
    }
    bytes.compact();
    chars.flip();
    scan(chars);
  }

  private void scan(CharSequence text) {
    int end = text.length();
    if (end == 0) return;
    int start = skipLf && text.charAt(0) == '\n' ? 1 : 0;
    skipLf = false;
    for (int i = start; i < end; i++) {
      char c = text.charAt(i);
      if (c != '\r' && c != '\n') continue;
      char head = data != null && i == start + 1 && !started && !emptyLine ? text.charAt(start) : 0;
      if (head == '>' || head == '-' || head == '<' || head == '.') {
        // Complete cursor lines never need a line buffer.
        line++;
        if (head == '.') closePhase();
        else {
          if (head == '<') data.pop(line);
          else data.anonymous(head, line);
          dirty = true;
        }
      } else {
        String tail = start < i ? piece(text, start, i, true) : "";
        endLine(tail);
      }
      if (c == '\r') {
        if (i + 1 == end) skipLf = true;
        else if (text.charAt(i + 1) == '\n') i++;
      }
      start = i + 1;
    }
    if (start < end) piece(text, start, end, false);
  }

  /** Return a complete logical line or value directly when no earlier pieces are buffered. */
  private String piece(CharSequence text, int start, int end, boolean complete) {
    if (emptyLine) throw new XaiopSyntaxError("empty line is a Content syntax error", line + 1);
    if (!started) {
      started = true;
      if (line == 0 && text.charAt(start) == '\ufeff') start++;
    }
    if (start == end) return "";
    if (state == LineState.START) {
      char head = text.charAt(start);
      if (data == null || "<>@=!?&".indexOf(head) >= 0) state = LineState.RAW;
      else state = head == '#' ? LineState.ANNOTATION : LineState.HEAD;
    }
    if (state == LineState.HEAD) {
      int colon = start;
      while (colon < end && text.charAt(colon) != ':') colon++;
      if (colon < end) {
        boolean keep;
        if (parts == null) {
          keep = data.beginContent(text, start, colon, line + 1);
        } else {
          parts.append(text, start, colon);
          keep = data.beginContent(parts, 0, parts.length(), line + 1);
          parts = null;
        }
        start = colon + 1;
        state = keep ? LineState.VALUE : LineState.SKIP;
      }
    }
    if (start == end || state == LineState.ANNOTATION) return "";
    if (state == LineState.SKIP) {
      checkEscapes(text, start, end);
    } else {
      if (complete && parts == null) return text.subSequence(start, end).toString();
      if (parts == null) parts = new StringBuilder(end - start);
      parts.append(text, start, end);
    }
    return "";
  }

  private void checkEscapes(CharSequence text, int start, int end) {
    for (int i = start; i < end; i++) {
      char next = text.charAt(i);
      if (holdSlash) {
        if (next != 'n' && next != 'r' && next != '\\') {
          throw new XaiopSyntaxError("unknown Content escape \\" + next, line + 1);
        }
        holdSlash = false;
      } else if (next == '\\') {
        holdSlash = true;
      }
    }
  }

  private void endLine(String tail) {
    if (!started) {
      emptyLine = true; // Trailing empty lines are ignored unless followed by more document text.
      return;
    }
    line++;
    LineState completed = state;
    state = LineState.START;
    started = false;
    if (holdSlash) throw new XaiopSyntaxError("incomplete Content escape (trailing backslash)", line);
    if (completed == LineState.SKIP || completed == LineState.ANNOTATION) {
      dirty = true;
      return;
    }
    String text = parts == null ? tail : parts.toString();
    parts = null;
    boolean dot = (completed == LineState.HEAD || completed == LineState.RAW) && text.equals(".");
    if (live != null) {
      // feedLine strips an initial BOM itself; preserve a second one as document text.
      live.feedLine(line == 1 && text.startsWith("\ufeff") ? "\ufeff" + text : text);
    } else if (completed == LineState.VALUE) {
      data.endContent(text, line);
    } else if (!dot) {
      if (text.isEmpty()) throw new XaiopSyntaxError("empty line is a Content syntax error", line);
      data.structure(text, line);
    }
    if (dot) closePhase();
    else dirty = true;
  }

  private void closePhase() {
    publish(Boundary.DOT);
    if (data != null) data.reset();
    dirty = false;
  }

  private void publish(Boundary boundary) {
    phase++;
    if (subscriptions.isEmpty()) return;
    Object root = live == null ? null : live.selectionRoot();
    boolean retired = false;
    for (Subscription<?> sub : subscriptions) {
      Object raw = data != null ? data.read(sub.path) : lookup(root, sub.path);
      if (raw == MISSING && !sub.present) continue;
      Context context = new Context(sub.path, phase, line, boundary);
      try {
        deliver(sub, raw, context);
        if (raw != MISSING && sub.take == Take.FIRST) {
          sub.done = true;
          retired = true;
        }
      } catch (XaiopSelectorError failure) {
        if (sub.onError == null) throw failure;
        invoke("onError", context, () -> {
          sub.onError.accept(failure);
          return null;
        });
      }
    }
    if (!retired) return;
    if (data != null) {
      for (Subscription<?> sub : subscriptions) {
        if (!sub.done) continue;
        sub.plan[sub.plan.length - 1].direct--;
        for (SelectorData.Plan step : sub.plan) step.active--;
      }
      for (Subscription<?> sub : subscriptions) if (sub.done) data.release(sub.path);
    }
    subscriptions.removeIf(sub -> sub.done);
  }

  private static Object lookup(Object value, List<Object> path) {
    for (Object part : path) {
      if (part instanceof String) {
        if (!(value instanceof Map<?, ?> map) || !map.containsKey(part)) return MISSING;
        value = map.get(part);
      } else {
        long index = ((Number) part).longValue();
        if (!(value instanceof List<?> list) || index >= list.size()) return MISSING;
        value = list.get((int) index);
      }
    }
    return value;
  }

  private <T> void deliver(Subscription<T> sub, Object raw, Context context) {
    if (raw == MISSING) {
      if (sub.verifyConstant) {
        throw new XaiopSelectorError("constant", "constant value disappeared", context, null);
      }
      sub.present = false;
      if (sub.onMissing != null) {
        invoke("onMissing", context, () -> {
          sub.onMissing.accept(context);
          return null;
        });
      }
      return;
    }
    if (sub.accepts != null && !sub.accepts.test(raw)) {
      throw new XaiopSelectorError("type", "value does not match subscription type", context, null);
    }
    if (sub.verifyConstant) {
      if (!sub.present) sub.baseline = Json.deepClone(raw);
      else if (!sameValue(sub.baseline, raw)) {
        throw new XaiopSelectorError("constant", "constant value changed", context, null);
      }
    }
    sub.present = true;
    Object value = data != null ? raw : Json.deepClone(raw);
    T mapped = invoke("map", context, () -> {
      T result = sub.mapper.apply(value, context);
      if (result instanceof CompletionStage<?> || result instanceof Future<?>) {
        throw new IllegalArgumentException("selector callbacks must be synchronous");
      }
      return result;
    });
    invoke("onValue", context, () -> {
      sub.onValue.accept(mapped, context);
      return null;
    });
  }

  private static boolean sameValue(Object left, Object right) {
    if (left == right) return true;
    if (left instanceof Number a && right instanceof Number b) return a.doubleValue() == b.doubleValue();
    if (left instanceof Map<?, ?> a && right instanceof Map<?, ?> b) {
      if (a.size() != b.size()) return false;
      for (Map.Entry<?, ?> field : a.entrySet()) {
        if (!b.containsKey(field.getKey()) || !sameValue(field.getValue(), b.get(field.getKey()))) return false;
      }
      return true;
    }
    if (left instanceof List<?> a && right instanceof List<?> b) {
      if (a.size() != b.size()) return false;
      for (int i = 0; i < a.size(); i++) if (!sameValue(a.get(i), b.get(i))) return false;
      return true;
    }
    return Objects.equals(left, right);
  }

  private static <T> T invoke(String callback, Context context, Supplier<T> run) {
    try {
      return run.get();
    } catch (RuntimeException | Error cause) {
      throw new XaiopSelectorError("handler", callback + " callback failed", context, cause);
    }
  }
}
