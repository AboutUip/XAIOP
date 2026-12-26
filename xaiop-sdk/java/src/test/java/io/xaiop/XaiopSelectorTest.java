package io.xaiop;

import static io.xaiop.Fixtures.list;
import static io.xaiop.Fixtures.map;
import static io.xaiop.XaiopSelector.Boundary.DOT;
import static io.xaiop.XaiopSelector.Boundary.EOF;
import static io.xaiop.XaiopSelector.Operators.ALL;
import static io.xaiop.XaiopSelector.Operators.DATA;
import static io.xaiop.XaiopSelector.SubscriptionOptions.mapped;
import static io.xaiop.XaiopSelector.SubscriptionOptions.of;
import static io.xaiop.XaiopSelector.Take.FIRST;
import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertInstanceOf;
import static org.junit.jupiter.api.Assertions.assertNull;
import static org.junit.jupiter.api.Assertions.assertSame;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;
import static org.junit.jupiter.api.Assertions.fail;

import io.xaiop.XaiopSelector.Context;
import io.xaiop.XaiopSelector.Operators;
import io.xaiop.types.Types;
import java.io.File;
import java.lang.management.ManagementFactory;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.ArrayList;
import java.util.Collections;
import java.util.List;
import java.util.Locale;
import java.util.Map;
import java.util.Random;
import java.util.concurrent.CompletableFuture;
import java.util.concurrent.TimeUnit;
import org.junit.jupiter.api.Assumptions;
import org.junit.jupiter.api.Test;
import org.junit.jupiter.params.ParameterizedTest;
import org.junit.jupiter.params.provider.EnumSource;

class XaiopSelectorTest {
  @Test
  void sharedSelectorCorpus() throws Exception {
    for (Map<?, ?> fixture : corpus("selector")) {
      List<?> modes = (List<?>) fixture.get("modes");
      for (Object mode : modes) {
        Operators operators = Operators.valueOf(mode.toString().toUpperCase(Locale.ROOT));
        boolean symbolKeys = Boolean.TRUE.equals(fixture.get("symbolKeys"));
        String wire = (String) fixture.get("wire");
        List<?> paths = (List<?>) fixture.get("paths");
        List<Map<String, Object>> reference = reference(wire, paths, symbolKeys);
        String label = mode + ": " + fixture.get("id");
        assertEquals(fixture.get("events"), reference, label);
        for (int size : new int[] {0, -1, 1, 7, 16384}) {
          assertEquals(reference, collect(operators, symbolKeys, wire, paths, size), label + " @ " + size);
        }
      }
    }
  }

  @Test
  void allModeRunsSharedProtocol08Operators() throws Exception {
    for (Map<?, ?> fixture : corpus("protocol-0.8")) {
      String kind = (String) fixture.get("kind");
      if (kind.equals("generate")) continue;
      boolean symbolKeys = Boolean.TRUE.equals(fixture.get("symbolKeys"));
      String wire = (String) fixture.get("wire");
      if (wire == null) wire = fixture.get("prefix") + (String) fixture.get("line");
      String text = wire;
      if (kind.equals("parse")) {
        List<?> paths = List.of(List.of());
        assertEquals(reference(text, paths, symbolKeys), collect(ALL, symbolKeys, text, paths, 3),
            (String) fixture.get("id"));
      } else {
        assertThrows(XaiopSyntaxError.class, () -> collect(ALL, symbolKeys, text, List.of(List.of()), 3),
            (String) fixture.get("id"));
      }
    }
  }

  @Test
  void dataMatchesFullParseAcrossRandomSparsePhasesAndChunkSizes() {
    Random random = new Random(582);
    for (int i = 0; i < 48; i++) {
      Map<String, Object> document = map("ignore", object(random), "profile", object(random),
          "rows", list(scalar(random), object(random), list(scalar(random), scalar(random))));
      String delimiter = i % 2 == 0 ? "\r\n" : "\n";
      String wire = "\ufeff" + Encode.encode(document, EncodeOptions.singlePhase())
          + String.join(delimiter, ".", "@profile>rows", ":append", ".", "profile:gone", ".",
              "@profile>rows", "id:8");
      List<List<?>> paths = List.of(List.of("profile", "name"), List.of("profile", "nested", "1"),
          List.of("profile", "rows", 2), List.of("rows", 1, "rows", 1, "id"),
          List.of("rows", 2, random.nextInt(2)), List.of("ignore", "name"), List.of("profile", "rows", "id"));
      List<List<?>> withRoot = new ArrayList<>(paths);
      withRoot.add(List.of());
      for (List<List<?>> selection : List.of(paths, withRoot)) {
        assertEquals(reference(wire, selection, false),
            collect(DATA, false, wire, selection, 1 + random.nextInt(19)), "case " + i);
      }
    }
  }

  @ParameterizedTest
  @EnumSource(Operators.class)
  void fragmentsRootKindBomPhasesAndOwnKeys(Operators operators) {
    for (String wire : List.of("\r\n", "", ".\n.\r\n\r", "\ufeff.\r#note\r", "\ufeff\ufeffa:1",
        "root:yes\r>obj\rvalue:line\\rnext", "\ufeff-\r\n:1\r\n-\r\n:true\r\n.\r",
        ">\n>__proto__\nprivate:1\n.\n@__proto__\nprivate:2\n.\n")) {
      List<?> paths = List.of(List.of(), List.of("root"), List.of("\ufeffa"), List.of(1, 0),
          List.of("__proto__", "private"), List.of("toString"));
      assertEquals(reference(wire, paths, false), collect(operators, false, wire, paths, 1), wire);
    }
    assertEquals(1, assertThrows(XaiopSyntaxError.class,
        () -> collect(operators, false, "\ufeff", List.of(List.of()), 1)).getLine());
    assertEquals(2, assertThrows(XaiopSyntaxError.class,
        () -> collect(operators, false, ">\n>bad\u00a0label", List.of(), 1)).getLine());
    assertEquals(collect(operators, true, ">\n@\u001f?box\nvalue:1", List.of(List.of("?box", "value")), 1),
        List.of(map("index", 0, "phase", 1, "line", 3, "boundary", "eof", "value", 1)));
  }

  @ParameterizedTest
  @EnumSource(Operators.class)
  void validatesUnsubscribedContentAndUtf8(Operators operators) {
    for (Map.Entry<String, Integer> invalid : Map.of(
        ">\n>ignore\na:\\q\n", 3, ">\n>ignore\na:trailing\\", 3, ">\n\r\nname:x\n", 2,
        ">\n>bad label\n", 2, ">\n@missing>>key\n", 2, ">\n:invalid\n", 2, ">\n<\n", 2,
        ">\n>ignore-\n>named\n", 3, ">\n>ignore\n-\n", 3).entrySet()) {
      for (int size : new int[] {0, -1, 1}) {
        var error = assertThrows(XaiopSyntaxError.class,
            () -> collect(operators, false, invalid.getKey(), List.of(List.of("only")), size));
        assertEquals(invalid.getValue(), error.getLine(), invalid.getKey());
      }
    }
    for (byte[] invalid : new byte[][] {{(byte) 0xff}, {(byte) 0xe4, (byte) 0xbd},
        {(byte) 0xed, (byte) 0xa0, (byte) 0x80}, {(byte) 0xc0, (byte) 0x80}}) {
      var selector = selector(operators, false).subscribe(List.of("only"), of((value, c) -> fail()))
          .push(utf8(">\nignore:"));
      var failure = assertThrows(XaiopSelectorError.class, () -> selector.push(invalid).finish());
      assertEquals("utf8", failure.code);
      assertEquals(2, failure.line);
      assertNull(failure.path);
      assertNull(failure.phase);
      assertEquals("closed", assertThrows(XaiopSelectorError.class, selector::finish).code);
    }
    for (var invalidPrefix : List.of("name:will-not-deliver\n.\n", "x:" + "a".repeat(16384 - 2) + "\n.\n")) {
      byte[] chunk = utf8(invalidPrefix + "x");
      chunk[chunk.length - 1] = (byte) 0xff;
      List<Object> seen = new ArrayList<>();
      var selector = selector(operators, false).subscribe(List.of(), of((value, c) -> seen.add(value)));
      assertEquals("utf8", assertThrows(XaiopSelectorError.class, () -> selector.push(chunk)).code);
      assertTrue(seen.isEmpty(), "the invalid window's valid prefix was published");
    }
    byte[] surrogate = utf8("name:will-not-deliver\n.\nxx");
    surrogate[surrogate.length - 2] = (byte) 0xed;
    surrogate[surrogate.length - 1] = (byte) 0xa0;
    var invalidSurrogate = selector(operators, false).subscribe(List.of("name"), of((value, c) -> fail()));
    assertEquals("utf8", assertThrows(XaiopSelectorError.class, () -> invalidSurrogate.push(surrogate)).code);

    List<Object> committed = new ArrayList<>();
    var laterInvalid = selector(operators, false).subscribe(List.of("name"), of((value, c) -> committed.add(value)));
    String phase = "name:ok\n.\n#";
    byte[] acrossWindows = utf8(phase + "a".repeat(16384 - phase.length()) + "x");
    acrossWindows[acrossWindows.length - 1] = (byte) 0xff;
    var laterError = assertThrows(XaiopSelectorError.class, () -> laterInvalid.push(acrossWindows));
    assertEquals("utf8", laterError.code);
    assertEquals(3, laterError.line);
    assertEquals(List.of("ok"), committed);

    String valid = "ignore:" + "a".repeat(16384 - 8) + "😀\\\\x\\n\nonly:é\n.\n";
    assertEquals(reference(valid, List.of(List.of("only")), false),
        collect(operators, false, valid, List.of(List.of("only")), 16389));
  }

  @ParameterizedTest
  @EnumSource(Operators.class)
  @SuppressWarnings("unchecked")
  void exactPathsTypeChecksAndIsolatedSnapshots(Operators operators) {
    List<Object> path = new ArrayList<>(List.of("profile"));
    List<Object> seen = new ArrayList<>();
    List<XaiopSelectorError> errors = new ArrayList<>();
    var options = mapped((value, context) -> {
      assertEquals(List.of("profile"), context.path());
      assertThrows(UnsupportedOperationException.class, () -> context.path().set(0, "mutate"));
      Map<String, Object> profile = (Map<String, Object>) value;
      String name = profile.get("name") + "!";
      profile.put("name", name);
      return name;
    }, (String name, Context context) -> seen.add(name));
    var selector = selector(operators, false).subscribe(path, options.type("object<name:string>"))
        .subscribe(List.of("profile"), of((value, c) -> seen.add(value)))
        .subscribe(List.of("price"), of((value, c) -> seen.add(value)).type("number").onError(errors::add))
        .subscribe(List.of("price"), mapped((value, c) -> Double.parseDouble(value.toString()) * 2,
            (Double value, Context c) -> seen.add(value)).type(List.of(Types.TYPE.INT, "number", "string")))
        .subscribe(List.of("rows"), of((value, c) -> seen.add(value)).type("array<object<id:int>>"));
    path.set(0, "unrelated");
    options.type("bool");
    selector.push(">\n>profile\nname:Ada\n.\nprice: 42\n>rows-\nid:1\n.\nprice:1.25").finish();
    assertEquals(List.of("Ada!", map("name", "Ada"), "Ada!", map("name", "Ada"), 84.0, list(map("id", 1)),
        "Ada!", map("name", "Ada"), 1.25, 2.5, list(map("id", 1))), seen);
    assertEquals(1, errors.size());
    var failure = errors.get(0);
    assertEquals(List.of("type", 8, 2, List.of("price")), List.of(failure.code, failure.line, failure.phase, failure.path));
    for (var entry : Map.of("null", "null", "boolean", "false", "string", "", "float", "1.25", "int", "-0").entrySet()) {
      selector(operators, false).subscribe(List.of("v"), of((value, c) -> {}).type(entry.getKey()))
          .push("v:" + entry.getValue()).finish();
    }
    selector(operators, false).subscribe(List.of("v"), of((value, c) -> {}).type("float"))
        .push("v:-9223372036854775808").finish();
    assertEquals("type", assertThrows(XaiopSelectorError.class, () -> selector(operators, false)
        .subscribe(List.of("v"), of((v, c) -> fail()).type("number")).push("v:1e10000").finish()).code);
  }

  @ParameterizedTest
  @EnumSource(Operators.class)
  @SuppressWarnings("unchecked")
  void constantsCompareRawValuesAndRetainBaseline(Operators operators) {
    List<Object> seen = new ArrayList<>();
    List<Object> errors = new ArrayList<>();
    selector(operators, false)
        .subscribe(List.of("meta"), mapped((value, c) -> {
          Map<String, Object> meta = (Map<String, Object>) value;
          int version = ((Number) meta.get("version")).intValue() + 10;
          meta.put("version", version);
          return version;
        }, (Integer value, Context c) -> seen.add(value)).type("object").constantVerify()
            .onError(e -> errors.add(List.of(e.code, e.phase))))
        .subscribe(List.of("meta", "version"), of((value, c) -> {}).constantVerify()
            .onError(e -> errors.add(List.of(e.code, e.phase))))
        .push(">\n>meta\nversion:1\nname:a\n.\nmeta:gone\n.\n>meta\nname:a\nversion:1.0\n.\n"
            + "@meta\nversion:2\n.\n@meta\nversion:1")
        .finish();
    assertEquals(List.of(11, 11, 11), seen);
    assertEquals(List.of(List.of("type", 2), List.of("constant", 2), List.of("constant", 4), List.of("constant", 4)), errors);
  }

  @ParameterizedTest
  @EnumSource(Operators.class)
  void firstValueRetriesAfterHandledErrorsAndMissingOccursOnlyOnce(Operators operators) {
    List<Object> seen = new ArrayList<>();
    RuntimeException cause = new IllegalStateException("bad");
    selector(operators, false)
        .subscribe(List.of("profile", "name"), mapped((value, context) -> {
          if (value.equals("bad")) throw cause;
          return "first:" + value;
        }, (String value, Context context) -> seen.add(value)).take(FIRST).onError(e -> {
          assertSame(cause, e.getCause());
          seen.add(e.code);
        }))
        .subscribe(List.of("profile", "name"), of((value, c) -> seen.add(value))
            .onMissing(c -> seen.add(c.boundary())))
        .subscribe(List.of("nullable"), of((value, c) -> seen.add(value)).take(FIRST))
        .push(">\n>profile\nname:bad\n.\n@profile\nname:draft\nname:ok\n.\nprofile:gone\n.\n.\n"
            + "nullable:null\n.\nnullable:later\n@profile\nname:again").finish();
    assertEquals(list("handler", "bad", "first:ok", "ok", DOT, null, "again"), seen);
  }

  @Test
  void dataPreservesDetachedShapeAndCompactsRetiredArraysInEitherOrder() {
    String wire = ">\n>rows-\nfirst:1\n-\n:null\n<\n>\nname:a\n<\n.\n@rows\nname:b\n.\n@rows\n:4\n.";
    List<List<?>> first = new ArrayList<>(List.of(List.of("rows", 0), List.of("rows", 1), List.of("rows")));
    List<List<?>> rest = List.of(List.of("rows", 2, "name"), List.of("rows", 3), List.of("rows", 4L));
    for (int order = 0; order < 2; order++) {
      List<Object> seen = new ArrayList<>();
      var selector = selector(DATA, false);
      for (List<?> path : first) selector.subscribe(path, of((v, c) -> seen.add(v)).take(FIRST));
      for (List<?> path : rest) selector.subscribe(path, of((v, c) -> seen.add(v)));
      feed(selector, wire, 1);
      List<List<?>> paths = new ArrayList<>(first);
      paths.addAll(rest);
      assertEquals(reference(wire, paths, false).stream()
          .filter(event -> (int) event.get("index") >= first.size() || event.get("phase").equals(1))
          .map(event -> event.get("value")).toList(), seen);
      Collections.reverse(first);
    }
    String detached = String.join("\r\n", ">", ">rows-", ">", ">ignored-", "-", ":no", "<", "<nested",
        "name:no", "@rows", ">", "name:yes", ".", "@rows", ":more", ".");
    List<?> paths = List.of(List.of("rows", 1, "name"), List.of("rows", 2));
    assertEquals(reference(detached, paths, false), collect(DATA, false, detached, paths, 1));
    assertEquals(5, assertThrows(XaiopSyntaxError.class, () -> collect(DATA, false,
        ">\n>rows-\n>\n>other-\n>invalid\n", paths, 1)).getLine());

    String replaced = ">\n>profile\nnames:skip\nname:ok\nname :skip\n>other-\n:old\n.\n"
        + "@profile\nother:replace\n@profile>other\n>nested\n<\n<\nname:final\n.";
    List<?> profile = List.of(List.of("profile", "name"));
    assertEquals(reference(replaced, profile, false), collect(DATA, false, replaced, profile, 1));
    assertEquals(List.of(map("index", 0, "phase", 4097, "line", 4098, "boundary", "dot", "value", "last")),
        collect(DATA, false, ".\n".repeat(4096) + "name:last\n.", List.of(List.of("name")), 0));
  }

  @Test
  @SuppressWarnings("unchecked")
  void dataReleasesRootAndDeliversIndependentFullArraySnapshots() {
    List<Object> seen = new ArrayList<>();
    selector(DATA, false).subscribe(List.of(), of((v, c) -> seen.add(v)).take(FIRST))
        .subscribe(List.of("rows", 2), of((v, c) -> seen.add(v)).take(FIRST))
        .subscribe(List.of("rows", 3), of((v, c) -> seen.add(v)))
        .push(">\n>unused-\n:original\n.\n>rows-\n>\nlarge:ignore\n<\n:discard\n.\n"
            + "@unused\n:must-still-be-an-array\n.\n@rows\n:once\n.\n@rows\n:live\n.\n").finish();
    assertEquals(List.of(map("unused", list("original")), "once", "live"), seen);

    seen.clear();
    selector(DATA, false).subscribe(List.of("rows"), of((v, c) -> {
      List<Object> rows = (List<Object>) v;
      ((Map<String, Object>) rows.get(0)).put("id", 99);
      rows.add("local");
    })).subscribe(List.of("rows"), of((v, c) -> seen.add(v)))
        .push(">\n>rows-\nid:1\n.\n").push("@rows\n:null\n.\n").finish();
    assertEquals(List.of(list(map("id", 1)), list(map("id", 1), null)), seen);
  }

  @Test
  void dataRejectsUnsupportedOperatorsAndClosesWithoutRoutingWireErrorsToSubscriptions() {
    for (String operator : List.of("=items", "!items", "?0", "&items", "+0", "~keep>>other", "^keep>>other",
        "%keep>other", "'addr value", ">'addr", "@items>?0", "@items>'addr")) {
      List<Object> seen = new ArrayList<>();
      var selector = selector(DATA, false).subscribe(List.of("keep"), of((value, c) -> seen.add(value))
          .onError(e -> fail("wire errors should not be dispatched")));
      var failure = assertThrows(XaiopSelectorError.class,
          () -> selector.push(">\nkeep:1\n.\n>items-\n" + operator + "\n"));
      assertEquals("unsupported-operator", failure.code, operator);
      assertEquals(5, failure.line);
      assertNull(failure.path);
      assertEquals(List.of(1), seen);
      assertEquals("closed", assertThrows(XaiopSelectorError.class, selector::finish).code);
    }
    assertEquals(List.of(map("index", 0, "phase", 1, "line", 3, "boundary", "eof", "value", "ok")),
        collect(DATA, false, ">\n>'key\nname:ok", List.of(List.of("'key", "name")), 0));
  }

  @Test
  void registrationAndLifecycleMisuseDoNotConsumeDocument() {
    var selector = new XaiopSelector();
    var options = of((v, c) -> {});
    for (var path : List.of(List.of(-1), List.of(1.1), List.of(Double.NaN), List.of(Long.MAX_VALUE), list((Object) null))) {
      assertThrows(IllegalArgumentException.class, () -> selector.subscribe(path, options));
    }
    for (var option : List.of(of((v, c) -> {}).type(List.of()), of((v, c) -> {}).type("unknown"),
        of((v, c) -> {}).take(FIRST).constantVerify())) {
      assertThrows(IllegalArgumentException.class, () -> selector.subscribe(List.of("x"), option));
    }
    selector.push("").push(new byte[0]).subscribe(List.of(9007199254740991L), options)
        .subscribe(List.of("x"), options).push("x:1");
    assertThrows(IllegalArgumentException.class, () -> selector.subscribe(List.of("late"), options));
    assertThrows(IllegalArgumentException.class, () -> selector.push(new byte[] {10}));
    assertSame(selector, selector.push("\n.\n").finish());
    assertEquals("closed", assertThrows(XaiopSelectorError.class, () -> selector.push("x:2")).code);
  }

  @Test
  void handlersAreSynchronousAndTerminalUnlessHandled() {
    var async = new XaiopSelector().subscribe(List.of("x"),
        mapped((v, c) -> CompletableFuture.completedFuture(v), (v, c) -> fail()));
    var asyncError = assertThrows(XaiopSelectorError.class, () -> async.push("x:1\n.\n"));
    assertEquals("handler", asyncError.code);
    assertEquals(2, asyncError.line);
    assertEquals("closed", assertThrows(XaiopSelectorError.class, async::finish).code);

    var reentrant = new XaiopSelector();
    reentrant.subscribe(List.of("x"), of((v, c) -> reentrant.push("x:2")));
    var reentrantError = assertThrows(XaiopSelectorError.class, () -> reentrant.push("x:1\n.\n"));
    assertEquals("handler", reentrantError.code);
    assertEquals("busy", assertInstanceOf(XaiopSelectorError.class, reentrantError.getCause()).code);

    RuntimeException cause = new RuntimeException("onError failed");
    var badHandler = new XaiopSelector().subscribe(List.of("x"), of((v, c) -> fail()).type("bool")
        .onError(e -> { throw cause; }));
    var onError = assertThrows(XaiopSelectorError.class, () -> badHandler.push("x:1").finish());
    assertEquals("handler", onError.code);
    assertSame(cause, onError.getCause());
    assertEquals(1, onError.line);

    List<Object> seen = new ArrayList<>();
    new XaiopSelector().subscribe(List.of("root", "x"), of((v, c) -> seen.add(v))
        .onMissing(c -> { throw cause; }).onError(e -> {
          assertSame(cause, e.getCause());
          seen.add(e.phase);
        })).push(">\n>root\nx:1\n.\n&root\n.\n.\n").finish();
    assertEquals(List.of(1, 2), seen);
  }

  @Test
  void dataSkipsLargeBodiesAndSparseArraySlotsUnderBoundedHeap() throws Exception {
    String executable = System.getProperty("os.name").startsWith("Windows") ? "java.exe" : "java";
    String java = Path.of(System.getProperty("java.home"), "bin", executable).toString();
    String classes = Path.of(XaiopSelector.class.getProtectionDomain().getCodeSource().getLocation().toURI()).toString();
    String tests = Path.of(HeapProbe.class.getProtectionDomain().getCodeSource().getLocation().toURI()).toString();
    Process process = new ProcessBuilder(java, "-Xmx24m", "-cp", classes + File.pathSeparator + tests,
        HeapProbe.class.getName()).redirectErrorStream(true).start();
    try {
      assertTrue(process.waitFor(25, TimeUnit.SECONDS), "sparse selector subprocess timed out");
      String output = new String(process.getInputStream().readAllBytes(), StandardCharsets.UTF_8);
      assertEquals(0, process.exitValue(), output);
    } finally {
      if (process.isAlive()) process.destroyForcibly();
    }
  }

  @Test
  void sparseSelectionDoesNotAllocateProportionallyToIgnoredPayload() {
    var bean = ManagementFactory.getThreadMXBean();
    Assumptions.assumeTrue(bean instanceof com.sun.management.ThreadMXBean);
    var memory = (com.sun.management.ThreadMXBean) bean;
    Assumptions.assumeTrue(memory.isThreadAllocatedMemorySupported() && memory.isThreadAllocatedMemoryEnabled());
    String wire = ">\n>rows-\n" + (":" + "123456789.25".repeat(85) + "\n").repeat(5000)
        + "id:7\n.\n";
    List<?> paths = List.of(List.of("rows", 5000, "id"));
    assertEquals(collect(ALL, false, wire, paths, 0), collect(DATA, false, wire, paths, 0));
    long thread = Thread.currentThread().getId();
    long before = memory.getThreadAllocatedBytes(thread);
    var events = collect(DATA, false, wire, paths, 0);
    long allocated = memory.getThreadAllocatedBytes(thread) - before;
    assertEquals(7, events.get(0).get("value"));
    assertTrue(allocated < 512 * 1024, "over 512 KiB allocated for sparse scan of 5 MiB: " + allocated);
  }

  public static final class HeapProbe {
    public static void main(String[] args) {
      List<Object> seen = new ArrayList<>();
      var selector = selector(DATA, false).subscribe(List.of("name"), of((v, c) -> seen.add(v)).take(FIRST))
          .subscribe(List.of("rows", 1_200_000, "id"), of((v, c) -> seen.add(v)));
      byte[] payload = utf8("9".repeat(128 * 1024));
      selector.push(utf8(">\nname:ok\nignore:"));
      for (int i = 0; i < 384; i++) selector.push(payload);
      selector.push(utf8("\n.\nname:"));
      for (int i = 0; i < 384; i++) selector.push(payload);
      selector.push(utf8("\n#"));
      for (int i = 0; i < 384; i++) selector.push(payload);
      selector.push(utf8("\n>rows-\n"));
      byte[] objects = utf8(">\nunused:123.25\n<\n".repeat(1000));
      for (int i = 0; i < 1200; i++) selector.push(objects);
      selector.push(utf8(".\n@rows\nid:7\n.\n")).finish();
      if (!seen.equals(List.of("ok", 7))) throw new AssertionError(seen);
    }
  }

  private static XaiopSelector selector(Operators operators, boolean symbolKeys) {
    return new XaiopSelector(new XaiopSelector.Options(operators, symbolKeys));
  }

  private static List<Map<String, Object>> collect(Operators operators, boolean symbolKeys,
      String wire, List<?> paths, int chunkSize) {
    List<Map<String, Object>> events = new ArrayList<>();
    var selector = selector(operators, symbolKeys);
    for (int i = 0; i < paths.size(); i++) {
      int index = i;
      selector.subscribe((List<?>) paths.get(i), of((value, c) -> events.add(event(index, c, "value", value)))
          .onMissing(c -> events.add(event(index, c, "missing", true))));
    }
    feed(selector, wire, chunkSize);
    return events;
  }

  private static void feed(XaiopSelector selector, String wire, int chunkSize) {
    if (chunkSize < 0) {
      for (int i = 0; i < wire.length(); i++) selector.push(wire.substring(i, i + 1));
    } else if (chunkSize == 0) {
      selector.push(wire);
    } else {
      byte[] bytes = utf8(wire);
      for (int i = 0; i < bytes.length; i += chunkSize) selector.push(bytes, i, Math.min(chunkSize, bytes.length - i));
    }
    selector.finish();
  }

  private static List<Map<String, Object>> reference(String wire, List<?> paths, boolean symbolKeys) {
    List<Map<String, Object>> events = new ArrayList<>();
    List<String> lines = new ArrayList<>(List.of(wire.split("\r\n|\r|\n", -1)));
    while (!lines.isEmpty() && lines.get(lines.size() - 1).isEmpty()) lines.remove(lines.size() - 1);
    boolean[] present = new boolean[paths.size()];
    int phase = 0;
    for (int i = 0; i < lines.size(); i++) {
      String logical = i == 0 ? lines.get(i).replaceFirst("^\ufeff", "") : lines.get(i);
      boolean dot = logical.equals(".");
      if (!dot && i + 1 < lines.size()) continue;
      phase++;
      Object tree = Parse.parse(String.join("\n", lines.subList(0, i + 1)), ParseOptions.of(false, symbolKeys));
      if (tree instanceof XaiopFragment fragment) tree = fragment.getEntries();
      for (int j = 0; j < paths.size(); j++) {
        var path = (List<?>) paths.get(j);
        Object value = project(tree, path);
        var context = new Context(List.of(), phase, i + 1, dot ? DOT : EOF);
        if (value != XaiopSelector.MISSING) {
          present[j] = true;
          events.add(event(j, context, "value", value));
        } else if (present[j]) {
          present[j] = false;
          events.add(event(j, context, "missing", true));
        }
      }
    }
    return events;
  }

  private static Object project(Object value, List<?> path) {
    for (Object part : path) {
      if (value instanceof Map<?, ?> object && part instanceof String && object.containsKey(part)) {
        value = object.get(part);
      } else if (value instanceof List<?> list && part instanceof Number n && n.longValue() < list.size()) {
        value = list.get(n.intValue());
      } else {
        return XaiopSelector.MISSING;
      }
    }
    return value;
  }

  private static Map<String, Object> event(int index, Context c, String key, Object value) {
    return map("index", index, "phase", c.phase(), "line", c.line(), "boundary",
        c.boundary().name().toLowerCase(Locale.ROOT), key, value);
  }

  private static List<?> caseRows(Path path) throws Exception {
    return (List<?>) ((Map<?, ?>) Json.parse(Files.readString(path))).get("cases");
  }

  private static List<Map<?, ?>> corpus(String name) throws Exception {
    for (Path dir = Path.of("").toAbsolutePath(); dir != null; dir = dir.getParent()) {
      Path path = dir.resolve("xaiop-sdk/conformance").resolve(name).resolve("cases.json");
      if (!Files.isRegularFile(path)) continue;
      List<Map<?, ?>> rows = new ArrayList<>();
      for (Object row : caseRows(path)) rows.add((Map<?, ?>) row);
      assertFalse(rows.isEmpty());
      return rows;
    }
    throw new IllegalStateException("conformance corpus not found: " + name);
  }

  private static byte[] utf8(String text) {
    return text.getBytes(StandardCharsets.UTF_8);
  }

  private static Map<String, Object> object(Random random) {
    return map("name", scalar(random), "nested", map("1", scalar(random)),
        "rows", list(scalar(random), map("id", scalar(random))));
  }

  private static Object scalar(Random random) {
    return list(null, false, true, 42, -3.25, "01", "", "é😀\\\r\n:?").get(random.nextInt(8));
  }
}
