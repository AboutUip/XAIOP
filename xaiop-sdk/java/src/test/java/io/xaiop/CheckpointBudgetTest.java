package io.xaiop;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertThrows;
import static org.junit.jupiter.api.Assertions.assertTrue;

import io.xaiop.stream.DotCheckpointEngine;
import java.util.ArrayList;
import java.util.List;
import java.util.Map;
import java.util.concurrent.atomic.AtomicInteger;
import org.junit.jupiter.api.Test;

class CheckpointBudgetTest {
  private static final String PHASE = ">\nk:1\n.\n";

  @Test
  void noLimitNeverNotifies() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder().onBudget(stats -> calls.incrementAndGet()).build();
    eng.push(PHASE);
    eng.finish();
    assertEquals(0, calls.get());
  }

  @Test
  void crossingNotifiesOnceUntilTheBufferDrops() {
    List<Integer> seen = new ArrayList<>();
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder()
            .budget(4)
            .onBudget(stats -> seen.add(stats.length))
            .build();
    eng.push(">\n");
    assertTrue(seen.isEmpty());
    eng.push("k:1\n.\n");
    assertEquals(1, seen.size());
    assertTrue(seen.get(0) >= 4);
    eng.push(">\nm:2\n.\n");
    assertEquals(1, seen.size());
  }

  @Test
  void hookCompactsAndTheNextCrossingNotifiesAgain() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine[] box = new DotCheckpointEngine[1];
    box[0] =
        DotCheckpointEngine.Options.builder()
            .budget(4)
            .onBudget(
                stats -> {
                  calls.incrementAndGet();
                  if (stats.committedAt > 0) box[0].compactCommitted();
                })
            .build();
    box[0].push(PHASE);
    assertEquals(1, calls.get());
    assertEquals(0, box[0].bufferStats().length);
    box[0].push(PHASE);
    assertEquals(2, calls.get());
    box[0].finish();
    assertEquals(Map.of("k", 1), box[0].snapshot());
  }

  @Test
  void noticeWithoutCompactLeavesTheSameTree() {
    DotCheckpointEngine plain = DotCheckpointEngine.Options.builder().build();
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine watched =
        DotCheckpointEngine.Options.builder()
            .budget(4)
            .onBudget(stats -> calls.incrementAndGet())
            .build();
    plain.push(PHASE);
    plain.finish();
    watched.push(PHASE);
    watched.finish();
    assertEquals(1, calls.get());
    assertEquals(plain.snapshot(), watched.snapshot());
  }

  @Test
  void clearBudgetStopsFurtherNotices() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine eng = DotCheckpointEngine.Options.builder().build();
    eng.budget(4);
    eng.onBudget(stats -> calls.incrementAndGet());
    eng.push(PHASE);
    assertEquals(1, calls.get());
    eng.clearBudget();
    eng.push(">\nm:2\n.\n");
    assertEquals(1, calls.get());
  }

  @Test
  void lengthEqualToTheLimitNotifiesAndOneUnderDoesNot() {
    String wire = ">\nk:1\n.\n";
    List<DotCheckpointEngine.BufferStats> hit = new ArrayList<>();
    DotCheckpointEngine exact =
        DotCheckpointEngine.Options.builder()
            .budget(wire.length())
            .onBudget(hit::add)
            .build();
    exact.push(wire);
    assertEquals(1, hit.size());
    assertEquals(wire.length(), hit.get(0).length);
    assertEquals(wire.length(), hit.get(0).committedAt);
    assertEquals(0, hit.get(0).pendingBytes);
    assertTrue(!hit.get(0).openPhase);

    AtomicInteger missed = new AtomicInteger();
    DotCheckpointEngine under =
        DotCheckpointEngine.Options.builder()
            .budget(wire.length() + 1)
            .onBudget(stats -> missed.incrementAndGet())
            .build();
    under.push(wire);
    under.finish();
    assertEquals(0, missed.get());
    assertEquals(Map.of("k", 1), under.snapshot());
  }

  @Test
  void oneCharacterAtATimeCrossesOnTheLastCharacter() {
    String wire = ">\nk:1\n.\n";
    List<Integer> seen = new ArrayList<>();
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder()
            .budget(wire.length())
            .onBudget(stats -> seen.add(stats.length))
            .build();
    for (int i = 0; i < wire.length() - 1; i++) eng.push(wire.substring(i, i + 1));
    assertTrue(seen.isEmpty());
    assertEquals(wire.length() - 1, eng.bufferStats().length);
    eng.push(wire.substring(wire.length() - 1));
    assertEquals(List.of(wire.length()), seen);
  }

  @Test
  void nonAsciiUsesBufferStatsLength() {
    String wire = ">\nk:你\n.\n";
    AtomicInteger hit = new AtomicInteger();
    AtomicInteger miss = new AtomicInteger();
    DotCheckpointEngine exact =
        DotCheckpointEngine.Options.builder()
            .budget(wire.length())
            .onBudget(stats -> hit.incrementAndGet())
            .build();
    DotCheckpointEngine above =
        DotCheckpointEngine.Options.builder()
            .budget(wire.length() + 1)
            .onBudget(stats -> miss.incrementAndGet())
            .build();
    exact.push(wire);
    above.push(wire);
    assertEquals(1, hit.get());
    assertEquals(0, miss.get());
    assertEquals(wire.length(), exact.bufferStats().length);
  }

  @Test
  void openLineReportsPendingBytes() {
    List<DotCheckpointEngine.BufferStats> seen = new ArrayList<>();
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder().budget(4).onBudget(seen::add).build();
    eng.push(">\nk:hello");
    assertEquals(1, seen.size());
    assertEquals(0, seen.get(0).committedAt);
    assertEquals(seen.get(0).length, seen.get(0).pendingBytes);
    assertTrue(seen.get(0).openPhase);
    eng.push("\n.\n");
    eng.finish();
    assertEquals(1, seen.size());
    assertEquals(Map.of("k", "hello"), eng.snapshot());
  }

  @Test
  void emptyInputAndNonPositiveLimitStayQuiet() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder()
            .budget(1)
            .onBudget(stats -> calls.incrementAndGet())
            .build();
    eng.push("");
    assertEquals(0, calls.get());
    eng.budget(0);
    eng.push(PHASE);
    eng.budget(-1);
    eng.push(PHASE);
    assertEquals(0, calls.get());
    assertThrows(IllegalArgumentException.class, () -> eng.onBudget(null));
  }

  @Test
  void hooksShareStatsFromBeforeCompact() {
    List<Integer> seen = new ArrayList<>();
    DotCheckpointEngine[] box = new DotCheckpointEngine[1];
    box[0] = DotCheckpointEngine.Options.builder().budget(4).build();
    box[0].onBudget(
        stats -> {
          seen.add(stats.length);
          box[0].compactCommitted();
        });
    box[0].onBudget(stats -> seen.add(stats.length));
    box[0].push(PHASE);
    assertEquals(List.of(PHASE.length(), PHASE.length()), seen);
    assertEquals(0, box[0].bufferStats().length);
  }

  @Test
  void compactOutsideTheHookArmsTheNextCrossing() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder()
            .budget(4)
            .onBudget(stats -> calls.incrementAndGet())
            .build();
    eng.push(PHASE);
    assertEquals(1, calls.get());
    eng.compactCommitted();
    eng.push(PHASE);
    assertEquals(2, calls.get());
    eng.finish();
    assertEquals(Map.of("k", 1), eng.snapshot());
  }

  @Test
  void tailThatStaysOverDoesNotNotifyAgain() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine[] box = new DotCheckpointEngine[1];
    box[0] =
        DotCheckpointEngine.Options.builder()
            .budget(4)
            .onBudget(
                stats -> {
                  calls.incrementAndGet();
                  if (stats.committedAt > 0) box[0].compactCommitted();
                })
            .build();
    box[0].push(">\na:1\n.\nk:" + "x".repeat(20));
    assertEquals(1, calls.get());
    assertTrue(box[0].bufferStats().length >= 4);
    box[0].push("y\n.\n");
    assertEquals(1, calls.get());
  }

  @Test
  void pushInsideTheHookDoesNotNest() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine[] box = new DotCheckpointEngine[1];
    box[0] =
        DotCheckpointEngine.Options.builder()
            .budget(4)
            .onBudget(
                stats -> {
                  if (calls.incrementAndGet() == 1) box[0].push(">\nm:2\n.\n");
                })
            .build();
    box[0].push(PHASE);
    box[0].finish();
    assertEquals(1, calls.get());
    assertEquals(Map.of("k", 1, "m", 2), box[0].snapshot());
  }

  @Test
  void throwingHookConsumesThatCrossing() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder()
            .budget(4)
            .onBudget(
                stats -> {
                  calls.incrementAndGet();
                  throw new IllegalStateException("budget-stop");
                })
            .build();
    IllegalStateException err = assertThrows(IllegalStateException.class, () -> eng.push(PHASE));
    assertEquals("budget-stop", err.getMessage());
    eng.push(">\nm:2\n.\n");
    eng.finish();
    assertEquals(1, calls.get());
    assertEquals(Map.of("k", 1, "m", 2), eng.snapshot());
  }

  @Test
  void historyRefusesCompactAndConsumesTheCrossing() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine[] box = new DotCheckpointEngine[1];
    box[0] =
        DotCheckpointEngine.Options.builder()
            .budget(4)
            .historySnapshot(true)
            .onBudget(
                stats -> {
                  calls.incrementAndGet();
                  box[0].compactCommitted();
                })
            .build();
    assertThrows(IllegalStateException.class, () -> box[0].push(PHASE));
    box[0].push(">\nm:2\n.\n");
    box[0].finish();
    assertEquals(1, calls.get());
    assertEquals(Map.of("k", 1, "m", 2), box[0].snapshot());
  }

  @Test
  void hookRegisteredAfterTheBufferIsOverRunsOnce() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine eng = DotCheckpointEngine.Options.builder().build();
    eng.push(PHASE);
    eng.budget(PHASE.length());
    eng.onBudget(stats -> calls.incrementAndGet());
    assertEquals(1, calls.get());
    eng.onBudget(stats -> calls.incrementAndGet());
    assertEquals(1, calls.get());
  }

  @Test
  void raisingTheLimitWaitsForTheNextCrossing() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder()
            .budget(4)
            .onBudget(stats -> calls.incrementAndGet())
            .build();
    eng.push(PHASE);
    eng.budget(100);
    assertEquals(1, calls.get());
    eng.push(">\nk:" + "a".repeat(100) + "\n.\n");
    assertEquals(2, calls.get());
  }

  @Test
  void loweringTheLimitWhileOverDoesNotNotifyAgain() {
    AtomicInteger calls = new AtomicInteger();
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder()
            .budget(4)
            .onBudget(stats -> calls.incrementAndGet())
            .build();
    eng.push(PHASE);
    eng.budget(2);
    eng.push(">\nm:2\n.\n");
    assertEquals(1, calls.get());
  }

  @Test
  void hookReturnIsNotASignal() {
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder().budget(4).onBudget(stats -> {}).build();
    eng.push(PHASE);
    assertEquals(PHASE.length(), eng.bufferStats().length);
  }

  @Test
  void streamProcessingOffNotifiesBeforeCommit() {
    List<Integer> seen = new ArrayList<>();
    DotCheckpointEngine eng =
        DotCheckpointEngine.Options.builder()
            .budget(4)
            .streamProcessing(false)
            .onBudget(stats -> seen.add(stats.committedAt))
            .build();
    eng.push(PHASE);
    assertEquals(List.of(0), seen);
    eng.finish();
    assertEquals(List.of(0), seen);
    assertEquals(Map.of("k", 1), eng.snapshot());
  }
}
