package io.xaiop;

import static org.junit.jupiter.api.Assertions.assertEquals;

import io.xaiop.stream.DotCheckpointEngine;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

class LimitTest {
  @Test
  void noLimitNeverNotifies() {
    AtomicInteger calls = new AtomicInteger();
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.onLimit(notice -> calls.incrementAndGet());
    parser.push(">\nk:abcd\n.\n");
    parser.finish();
    assertEquals(0, calls.get());
    assertEquals(Map.of("k", "abcd"), parser.value());
  }

  @Test
  void decodedContentCrossesTheLineLimitOncePerLine() {
    List<Map<String, Object>> seen = new ArrayList<>();
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.lineLimit(4);
    parser.onLimit(seen::add);
    parser.push(">\nk:abc");
    assertEquals(0, seen.size());
    parser.push("d\n");
    assertEquals(1, seen.size());
    assertEquals("line", seen.get(0).get("kind"));
    assertEquals(4, seen.get(0).get("length"));
    parser.push("m:abcd\n.\n");
    parser.finish();
    assertEquals(2, seen.size());
    assertEquals(Map.of("k", "abcd", "m", "abcd"), parser.value());
  }

  @Test
  void treeLimitCountsFedCharactersAndWalkStaysQuiet() {
    List<String> seen = new ArrayList<>();
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.treeLimit(4);
    parser.onLimit(notice -> seen.add(notice.get("kind") + ":" + notice.get("length")));
    parser.push(">\nk:ab\n.\n");
    parser.finish();
    assertEquals(List.of("tree:4"), seen);
    assertEquals(Map.of("k", "ab"), parser.value());

    AtomicInteger walk = new AtomicInteger();
    XaiopByteParser walking = new XaiopByteParser("walk", false, false);
    walking.treeLimit(1);
    walking.onLimit(notice -> walk.incrementAndGet());
    walking.push(">\nk:abcd\n.\n");
    walking.finish();
    assertEquals(0, walk.get());
  }

  @Test
  void smallerOverwriteArmsTheNextTreeCrossing() {
    AtomicInteger calls = new AtomicInteger();
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.treeLimit(5);
    parser.onLimit(notice -> calls.incrementAndGet());
    parser.push(">\nk:abcd\n");
    assertEquals(1, calls.get());
    parser.push("k:a\n");
    assertEquals(1, calls.get());
    parser.push("k:abcd\n.\n");
    parser.finish();
    assertEquals(2, calls.get());
    assertEquals(Map.of("k", "abcd"), parser.value());
  }

  @Test
  void omittedSiblingDoesNotAddToTheTree() {
    AtomicInteger calls = new AtomicInteger();
    XaiopByteParser parser = new XaiopByteParser("addressable", false, false);
    parser.treeLimit(11);
    parser.watch(List.of("keep"));
    parser.onLimit(notice -> calls.incrementAndGet());
    parser.push(">\n>keep\nv:aa\n<\n>skip\nv:bbbbbbbb\n<\n.\n");
    parser.finish();
    assertEquals(0, calls.get());
    assertEquals(Map.of("keep", Map.of("v", "aa")), parser.value());
  }

  @Test
  void checkpointOpenValueAndFedTreeUseTheSameCounts() {
    List<String> seen = new ArrayList<>();
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder()
            .lineLimit(4)
            .treeLimit(4)
            .onLimit(notice -> seen.add(notice.get("kind") + ":" + notice.get("length")))
            .build();
    eng.push(">\nk:abc");
    assertEquals(List.of(), seen);
    eng.push("d\n.\n");
    eng.finish();
    assertEquals(List.of("line:4", "tree:6"), seen);
    assertEquals(Map.of("k", "abcd"), eng.snapshot());
  }
}
