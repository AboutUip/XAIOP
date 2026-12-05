package stream_test

import (
	"encoding/json"
	"testing"

	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/stream"
)

const budgetPhase = ">\nk:1\n.\n"

func TestCheckpointLineAndTreeLimits(t *testing.T) {
	var seen []string
	eng := stream.NewDotCheckpointEngine(stream.Hooks{
		LineLimit: 4,
		TreeLimit: 4,
		OnLimit: func(notice map[string]any) {
			seen = append(seen, notice["kind"].(string)+":"+itoaBudget(notice["length"]))
		},
	})
	if err := eng.Push(">\nk:abc"); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 0 {
		t.Fatalf("early %#v", seen)
	}
	if err := eng.Push("d\n.\n"); err != nil {
		t.Fatal(err)
	}
	eng.Finish()
	if len(seen) != 2 || seen[0] != "line:4" || seen[1] != "tree:6" {
		t.Fatalf("seen %#v snapshot %#v", seen, eng.Snapshot())
	}
}

func itoaBudget(v any) string {
	n, ok := v.(int)
	if !ok {
		return ""
	}
	if n == 0 {
		return "0"
	}
	var b [8]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}

func TestBudgetNoLimitNeverNotifies(t *testing.T) {
	calls := 0
	eng := stream.NewDotCheckpointEngine(stream.Hooks{
		OnBudget: func(stream.BufferStats) { calls++ },
	})
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	eng.Finish()
	if calls != 0 {
		t.Fatalf("calls = %d", calls)
	}
}

func TestBudgetCrossingNotifiesOnce(t *testing.T) {
	var seen []int
	eng := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget: 4,
		OnBudget: func(stats stream.BufferStats) {
			seen = append(seen, stats.Length)
		},
	})
	if err := eng.Push(">\n"); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 0 {
		t.Fatalf("early notice %#v", seen)
	}
	if err := eng.Push("k:1\n.\n"); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 1 || seen[0] < 4 {
		t.Fatalf("seen %#v", seen)
	}
	if err := eng.Push(">\nm:2\n.\n"); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 1 {
		t.Fatalf("second notice %#v", seen)
	}
}

func TestBudgetHookCompactsAndRearms(t *testing.T) {
	calls := 0
	var eng *stream.DotCheckpointEngine
	eng = stream.NewDotCheckpointEngine(stream.Hooks{
		Budget: 4,
		OnBudget: func(stats stream.BufferStats) {
			calls++
			if stats.CommittedAt > 0 {
				if _, err := eng.CompactCommitted(false); err != nil {
					t.Fatal(err)
				}
			}
		},
	})
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	if calls != 1 || eng.BufferStats().Length != 0 {
		t.Fatalf("calls %d length %d", calls, eng.BufferStats().Length)
	}
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatalf("calls %d", calls)
	}
	eng.Finish()
	got := eng.Snapshot()
	want := map[string]any{"k": int64(1)}
	if !jsonEqual(got, want) {
		t.Fatalf("snapshot %#v", got)
	}
}

func TestBudgetNoticeLeavesTheTree(t *testing.T) {
	plain := stream.NewDotCheckpointEngine(stream.Hooks{})
	calls := 0
	watched := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget:   4,
		OnBudget: func(stream.BufferStats) { calls++ },
	})
	if err := plain.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	plain.Finish()
	if err := watched.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	watched.Finish()
	if calls != 1 {
		t.Fatalf("calls %d", calls)
	}
	if !jsonEqual(plain.Snapshot(), watched.Snapshot()) {
		t.Fatalf("plain %#v watched %#v", plain.Snapshot(), watched.Snapshot())
	}
}

func TestClearBudgetStopsNotices(t *testing.T) {
	calls := 0
	eng := stream.NewDotCheckpointEngine(stream.Hooks{})
	eng.Budget(4)
	eng.OnBudget(func(stream.BufferStats) { calls++ })
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("calls %d", calls)
	}
	eng.ClearBudget()
	if err := eng.Push(">\nm:2\n.\n"); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("calls after clear %d", calls)
	}
}

func TestBudgetExactLimitAndOneUnder(t *testing.T) {
	wire := ">\nk:1\n.\n"
	var hit []stream.BufferStats
	exact := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget: len(wire),
		OnBudget: func(stats stream.BufferStats) {
			hit = append(hit, stats)
		},
	})
	if err := exact.Push(wire); err != nil {
		t.Fatal(err)
	}
	if len(hit) != 1 || hit[0].Length != len(wire) || hit[0].CommittedAt != len(wire) || hit[0].PendingBytes != 0 || hit[0].OpenPhase {
		t.Fatalf("hit %#v", hit)
	}
	miss := 0
	under := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget:   len(wire) + 1,
		OnBudget: func(stream.BufferStats) { miss++ },
	})
	if err := under.Push(wire); err != nil {
		t.Fatal(err)
	}
	under.Finish()
	if miss != 0 {
		t.Fatalf("miss %d", miss)
	}
	if !jsonEqual(under.Snapshot(), map[string]any{"k": int64(1)}) {
		t.Fatalf("snapshot %#v", under.Snapshot())
	}
}

func TestBudgetLastCharacterCrosses(t *testing.T) {
	wire := ">\nk:1\n.\n"
	var seen []int
	eng := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget: len(wire),
		OnBudget: func(stats stream.BufferStats) {
			seen = append(seen, stats.Length)
		},
	})
	for _, r := range wire[:len(wire)-1] {
		if err := eng.Push(string(r)); err != nil {
			t.Fatal(err)
		}
	}
	if len(seen) != 0 || eng.BufferStats().Length != len(wire)-1 {
		t.Fatalf("seen %#v length %d", seen, eng.BufferStats().Length)
	}
	if err := eng.Push(wire[len(wire)-1:]); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 1 || seen[0] != len(wire) {
		t.Fatalf("seen %#v", seen)
	}
}

func TestBudgetNonASCIIUsesBufferLength(t *testing.T) {
	wire := ">\nk:你\n.\n"
	hit, miss := 0, 0
	exact := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget:   len(wire),
		OnBudget: func(stream.BufferStats) { hit++ },
	})
	above := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget:   len(wire) + 1,
		OnBudget: func(stream.BufferStats) { miss++ },
	})
	if err := exact.Push(wire); err != nil {
		t.Fatal(err)
	}
	if err := above.Push(wire); err != nil {
		t.Fatal(err)
	}
	if hit != 1 || miss != 0 || exact.BufferStats().Length != len(wire) {
		t.Fatalf("hit %d miss %d length %d want %d", hit, miss, exact.BufferStats().Length, len(wire))
	}
}

func TestBudgetOpenLineReportsPending(t *testing.T) {
	var seen []stream.BufferStats
	eng := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget: 4,
		OnBudget: func(stats stream.BufferStats) {
			seen = append(seen, stats)
		},
	})
	if err := eng.Push(">\nk:hello"); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 1 || seen[0].CommittedAt != 0 || seen[0].PendingBytes != seen[0].Length || !seen[0].OpenPhase {
		t.Fatalf("seen %#v", seen)
	}
	if err := eng.Push("\n.\n"); err != nil {
		t.Fatal(err)
	}
	eng.Finish()
	if len(seen) != 1 || !jsonEqual(eng.Snapshot(), map[string]any{"k": "hello"}) {
		t.Fatalf("seen %d snapshot %#v", len(seen), eng.Snapshot())
	}
}

func TestBudgetEmptyAndNonPositiveStayQuiet(t *testing.T) {
	calls := 0
	eng := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget:   1,
		OnBudget: func(stream.BufferStats) { calls++ },
	})
	if err := eng.Push(""); err != nil {
		t.Fatal(err)
	}
	eng.Budget(0)
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	eng.Budget(-3)
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	if calls != 0 {
		t.Fatalf("calls %d", calls)
	}
}

func TestBudgetHooksSharePreCompactStats(t *testing.T) {
	var seen []int
	var eng *stream.DotCheckpointEngine
	eng = stream.NewDotCheckpointEngine(stream.Hooks{Budget: 4})
	eng.OnBudget(func(stats stream.BufferStats) {
		seen = append(seen, stats.Length)
		if _, err := eng.CompactCommitted(false); err != nil {
			t.Fatal(err)
		}
	})
	eng.OnBudget(func(stats stream.BufferStats) {
		seen = append(seen, stats.Length)
	})
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 2 || seen[0] != len(budgetPhase) || seen[1] != len(budgetPhase) || eng.BufferStats().Length != 0 {
		t.Fatalf("seen %#v length %d", seen, eng.BufferStats().Length)
	}
}

func TestBudgetCompactOutsideRearms(t *testing.T) {
	calls := 0
	eng := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget:   4,
		OnBudget: func(stream.BufferStats) { calls++ },
	})
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	if _, err := eng.CompactCommitted(false); err != nil {
		t.Fatal(err)
	}
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	eng.Finish()
	if calls != 2 || !jsonEqual(eng.Snapshot(), map[string]any{"k": int64(1)}) {
		t.Fatalf("calls %d snapshot %#v", calls, eng.Snapshot())
	}
}

func TestBudgetTailStaysOver(t *testing.T) {
	calls := 0
	var eng *stream.DotCheckpointEngine
	eng = stream.NewDotCheckpointEngine(stream.Hooks{
		Budget: 4,
		OnBudget: func(stats stream.BufferStats) {
			calls++
			if stats.CommittedAt > 0 {
				if _, err := eng.CompactCommitted(false); err != nil {
					t.Fatal(err)
				}
			}
		},
	})
	if err := eng.Push(">\na:1\n.\nk:" + repeat('x', 20)); err != nil {
		t.Fatal(err)
	}
	if calls != 1 || eng.BufferStats().Length < 4 {
		t.Fatalf("calls %d length %d", calls, eng.BufferStats().Length)
	}
	if err := eng.Push("y\n.\n"); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("calls %d", calls)
	}
}

func TestBudgetPushInsideHookDoesNotNest(t *testing.T) {
	calls := 0
	var eng *stream.DotCheckpointEngine
	eng = stream.NewDotCheckpointEngine(stream.Hooks{
		Budget: 4,
		OnBudget: func(stream.BufferStats) {
			calls++
			if calls == 1 {
				if err := eng.Push(">\nm:2\n.\n"); err != nil {
					t.Fatal(err)
				}
			}
		},
	})
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	eng.Finish()
	if calls != 1 || !jsonEqual(eng.Snapshot(), map[string]any{"k": int64(1), "m": int64(2)}) {
		t.Fatalf("calls %d snapshot %#v", calls, eng.Snapshot())
	}
}

func TestBudgetPanicConsumesCrossing(t *testing.T) {
	calls := 0
	eng := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget: 4,
		OnBudget: func(stream.BufferStats) {
			calls++
			panic("budget-stop")
		},
	})
	func() {
		defer func() {
			if recover() == nil {
				t.Fatal("expected panic")
			}
		}()
		_ = eng.Push(budgetPhase)
	}()
	if err := eng.Push(">\nm:2\n.\n"); err != nil {
		t.Fatal(err)
	}
	eng.Finish()
	if calls != 1 || !jsonEqual(eng.Snapshot(), map[string]any{"k": int64(1), "m": int64(2)}) {
		t.Fatalf("calls %d snapshot %#v", calls, eng.Snapshot())
	}
}

func TestBudgetHistoryRefusalConsumesCrossing(t *testing.T) {
	calls := 0
	var compactErr error
	var eng *stream.DotCheckpointEngine
	eng = stream.NewDotCheckpointEngine(stream.Hooks{
		Budget:          4,
		HistorySnapshot: true,
		OnBudget: func(stream.BufferStats) {
			calls++
			_, compactErr = eng.CompactCommitted(false)
		},
	})
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	if compactErr == nil || calls != 1 {
		t.Fatalf("err %v calls %d", compactErr, calls)
	}
	if err := eng.Push(">\nm:2\n.\n"); err != nil {
		t.Fatal(err)
	}
	eng.Finish()
	if calls != 1 || !jsonEqual(eng.Snapshot(), map[string]any{"k": int64(1), "m": int64(2)}) {
		t.Fatalf("calls %d snapshot %#v", calls, eng.Snapshot())
	}
}

func TestBudgetLateHookRunsOnce(t *testing.T) {
	calls := 0
	eng := stream.NewDotCheckpointEngine(stream.Hooks{})
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	eng.Budget(len(budgetPhase))
	eng.OnBudget(func(stream.BufferStats) { calls++ })
	if calls != 1 {
		t.Fatalf("calls %d", calls)
	}
	eng.OnBudget(func(stream.BufferStats) { calls++ })
	if calls != 1 {
		t.Fatalf("late hook fired, calls %d", calls)
	}
}

func TestBudgetRaisingLimitWaits(t *testing.T) {
	calls := 0
	eng := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget:   4,
		OnBudget: func(stream.BufferStats) { calls++ },
	})
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	eng.Budget(100)
	if calls != 1 {
		t.Fatalf("calls %d", calls)
	}
	if err := eng.Push(">\nk:" + repeat('a', 100) + "\n.\n"); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatalf("calls %d", calls)
	}
}

func TestBudgetLoweringLimitWhileOverStaysQuiet(t *testing.T) {
	calls := 0
	eng := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget:   4,
		OnBudget: func(stream.BufferStats) { calls++ },
	})
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	eng.Budget(2)
	if err := eng.Push(">\nm:2\n.\n"); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("calls %d", calls)
	}
}

func TestBudgetStreamProcessingOffNotifiesBeforeCommit(t *testing.T) {
	off := false
	var seen []int
	eng := stream.NewDotCheckpointEngine(stream.Hooks{
		Budget:           4,
		StreamProcessing: &off,
		OnBudget: func(stats stream.BufferStats) {
			seen = append(seen, stats.CommittedAt)
		},
	})
	if err := eng.Push(budgetPhase); err != nil {
		t.Fatal(err)
	}
	eng.Finish()
	if len(seen) != 1 || seen[0] != 0 || !jsonEqual(eng.Snapshot(), map[string]any{"k": int64(1)}) {
		t.Fatalf("seen %#v snapshot %#v", seen, eng.Snapshot())
	}
}

func repeat(ch byte, n int) string {
	b := make([]byte, n)
	for i := range b {
		b[i] = ch
	}
	return string(b)
}

func jsonEqual(a, b any) bool {
	ab, err1 := json.Marshal(a)
	bb, err2 := json.Marshal(b)
	return err1 == nil && err2 == nil && string(ab) == string(bb)
}
