package io.xaiop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import org.junit.jupiter.api.Test;

class ByteDecideTest {
  @Test
  void textHookRewritesValue() {
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.onDecide(
        ctx -> {
          if ("text".equals(ctx.get("when")) && "hel".equals(ctx.get("text"))) return "HEL";
          return null;
        });
    parser.push(">\nk:hel");
    parser.push("lo\n.\n");
    parser.finish();
    assertEquals(Map.of("k", "HELlo"), parser.value());
  }

  @Test
  void lineHookDrops() {
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.onDecide(
        ctx -> {
          if (!"line".equals(ctx.get("when"))) return null;
          String raw = String.valueOf(ctx.get("raw"));
          if (raw.startsWith("b:")) return XaiopByteParser.Decide.DROP;
          if ("a:1".equals(raw)) return "a:7";
          return null;
        });
    parser.push(">\na:1\nb:2\nc:3\n.\n");
    parser.finish();
    assertEquals(Map.of("a", 7, "c", 3), parser.value());
  }

  @Test
  void errorHookKeepsParserOpen() {
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.onDecide(ctx -> "error".equals(ctx.get("when")) ? XaiopByteParser.Decide.DROP : null);
    parser.push(">\nk:ab\\q\nk:2\n.\n");
    parser.finish();
    assertFalse(parserEventsFailed(parser));
    assertEquals(Map.of("k", 2), parser.value());
  }

  @Test
  void decideGuessMatchesRecover() {
    String wire = ">\nk:ab\\q\n.\n";
    XaiopByteParser preset = new XaiopByteParser("addressable", false, false, "guess");
    preset.push(wire);
    preset.finish();
    XaiopByteParser hooked = new XaiopByteParser("addressable", false, false);
    hooked.onDecide(
        ctx -> "error".equals(ctx.get("when")) ? XaiopByteParser.Decide.guess(ctx) : null);
    hooked.push(wire);
    hooked.finish();
    assertEquals(preset.value(), hooked.value());
  }

  @Test
  void chainSeesRewriteThenDrop() {
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.onDecide(
        ctx -> {
          if (!"text".equals(ctx.get("when"))) return null;
          return "ab".equals(ctx.get("text")) ? "AB" : null;
        });
    parser.onDecide(
        ctx -> {
          if (!"text".equals(ctx.get("when"))) return null;
          return "AB".equals(ctx.get("text")) ? XaiopByteParser.Decide.DROP : null;
        });
    parser.push(">\nk:ab\n.\n");
    parser.finish();
    assertEquals(Map.of("k", ""), parser.value());
  }

  @Test
  void clearDecideRestoresFailure() {
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.onDecide(ctx -> XaiopByteParser.Decide.DROP);
    parser.clearDecide();
    assertThrows(XaiopByteError.class, () -> parser.push("k:ab\\q\n"));
  }

  @Test
  void textRewriteTypesNumbersAndNewlines() {
    XaiopByteParser numbers = new XaiopByteParser("addressable", false, false);
    numbers.onDecide(ctx -> "text".equals(ctx.get("when")) && "1".equals(ctx.get("text")) ? "42" : null);
    numbers.push(">\nk:1\n.\n");
    numbers.finish();
    assertEquals(Map.of("k", 42), numbers.value());

    XaiopByteParser lines = new XaiopByteParser("addressable", false, false);
    lines.onDecide(ctx -> "text".equals(ctx.get("when")) && "a".equals(ctx.get("text")) ? "b\nc" : null);
    lines.push(">\nk:a\n.\n");
    lines.finish();
    assertEquals(Map.of("k", "b\nc"), lines.value());
  }

  @Test
  void lineDropCancelsOpenedContent() {
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false).retainEvents();
    parser.onDecide(
        ctx -> "line".equals(ctx.get("when")) && "k:1".equals(ctx.get("raw"))
            ? XaiopByteParser.Decide.DROP
            : null);
    parser.push(">\nk:1\n.\n");
    parser.finish();
    assertTrue(parser.events().stream().anyMatch(ev -> "content-cancel".equals(ev.get("type"))));
    assertFalse(parser.events().stream().anyMatch(ev -> "content-commit".equals(ev.get("type"))));
    assertEquals(Map.of(), parser.value());
  }

  @Test
  void splitBadEscapeKeepsTheNextLine() {
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.onDecide(ctx -> "error".equals(ctx.get("when")) ? XaiopByteParser.Decide.DROP : null);
    parser.push(">\nk:ab\\q");
    parser.push("XX\nk:3\n.\n");
    parser.finish();
    assertEquals(Map.of("k", 3), parser.value());
  }

  @Test
  void illegalReplacementClosesParser() {
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.onDecide(ctx -> "error".equals(ctx.get("when")) ? "" : null);
    assertThrows(XaiopByteError.class, () -> parser.push(">\nk:ab\\q\n.\n"));
  }

  @Test
  void nullOnErrorFallsThroughToGuess() {
    String wire = ">\nk:ab\\q\n.\n";
    XaiopByteParser preset = new XaiopByteParser("addressable", false, false, "guess");
    preset.push(wire);
    preset.finish();
    XaiopByteParser hooked = new XaiopByteParser("addressable", false, false, "guess");
    hooked.onDecide(ctx -> null);
    hooked.push(wire);
    hooked.finish();
    assertEquals(preset.value(), hooked.value());
  }

  @Test
  void eventLogDropsUnlessRetained() {
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    List<Map<String, Object>> batch = parser.push(">\nk:1\n");
    assertTrue(parser.events().isEmpty());
    assertTrue(batch.stream().anyMatch(ev -> "content-commit".equals(ev.get("type"))));
    parser.retainEvents();
    parser.push("m:2\n");
    parser.finish();
    assertTrue(parser.events().stream().anyMatch(ev -> "content-commit".equals(ev.get("type"))));
    assertEquals(Map.of("k", 1, "m", 2), parser.value());
  }

  @Test
  void watchedPathSkipsSiblingSubtree() {
    XaiopByteParser.Sink sink = new XaiopByteParser.Sink("addressable", false, false);
    List<String> texts = new ArrayList<>();
    sink.on(List.of("keep", "v"), "append", (text, ev) -> texts.add(text), null);
    List<Map<String, Object>> batch = sink.push(">\n>keep\nv:1\n>skip\nv:9\n<\nv:2\n");
    sink.finish();
    assertEquals(List.of("1", "2"), texts);
    assertFalse(batch.stream().anyMatch(ev -> "9".equals(ev.get("text"))));
    assertEquals(Map.of("keep", Map.of("v", 2)), sink.value());
  }

  @Test
  void escapedScanStaysLinear() {
    timeSlashes(4_000);
    long small = timeSlashes(64_000);
    long large = timeSlashes(256_000);
    assertTrue(large < small * 6, "256k " + large + "ms vs 64k " + small + "ms");
    assertTrue(large < 1000, "256k took " + large + "ms");
  }

  private static long timeSlashes(int n) {
    String body = "\\".repeat(n);
    XaiopByteParser parser = new XaiopByteParser("walk", false, false);
    long t0 = System.nanoTime();
    parser.push("k:" + body + "\n");
    parser.finish();
    return (System.nanoTime() - t0) / 1_000_000;
  }

  private static boolean parserEventsFailed(XaiopByteParser parser) {
    return parser.events().stream().anyMatch(ev -> "error".equals(ev.get("type")));
  }
}
