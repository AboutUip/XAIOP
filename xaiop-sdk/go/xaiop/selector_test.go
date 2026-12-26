package xaiop

import (
	"encoding/json"
	"errors"
	"fmt"
	"math/rand"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"slices"
	"strings"
	"testing"

	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/types"
)

type selectorEvent struct {
	Index    int
	Phase    int
	Line     int
	Boundary string
	Value    any
	Missing  bool
}

func newTestSelector(t testing.TB, opts SelectorOptions) *XaiopSelector {
	t.Helper()
	s, err := NewXaiopSelector(opts)
	if err != nil {
		t.Fatal(err)
	}
	return s
}

func addTestSubscription(t testing.TB, s *XaiopSelector, path SelectorPath, opts SubscriptionOptions) {
	t.Helper()
	if err := s.Subscribe(path, opts); err != nil {
		t.Fatal(err)
	}
}

func feedTestSelector(s *XaiopSelector, wire string, size int, useBytes bool) error {
	var src []byte
	if useBytes {
		src = []byte(wire)
	}
	for start := 0; start < len(wire); start += size {
		end := min(start+size, len(wire))
		var err error
		if useBytes {
			err = s.PushBytes(src[start:end])
		} else {
			err = s.Push(wire[start:end])
		}
		if err != nil {
			return err
		}
	}
	return s.Finish()
}

func collectSelector(t *testing.T, opts SelectorOptions, paths []SelectorPath, wire string, size int, useBytes bool) ([]selectorEvent, error) {
	t.Helper()
	s := newTestSelector(t, opts)
	var events []selectorEvent
	for index, path := range paths {
		addTestSubscription(t, s, path, SubscriptionOptions{
			OnValue: func(value any, ctx SelectionContext) error {
				if !slices.Equal(path, ctx.Path) {
					t.Fatalf("path: got %v, want %v", ctx.Path, path)
				}
				events = append(events, selectorEvent{index, ctx.Phase, ctx.Line, ctx.Boundary, value, false})
				return nil
			},
			OnMissing: func(ctx SelectionContext) error {
				events = append(events, selectorEvent{index, ctx.Phase, ctx.Line, ctx.Boundary, nil, true})
				return nil
			},
		})
	}
	return events, feedTestSelector(s, wire, size, useBytes)
}

func assertSelectorEvents(t *testing.T, got, want []selectorEvent) {
	t.Helper()
	if len(got) != len(want) {
		t.Fatalf("events: got %#v, want %#v", got, want)
	}
	for i, actual := range got {
		expected := want[i]
		if !valuesEqual(actual.Value, expected.Value) {
			t.Errorf("event %d: got value %#v, want %#v", i, actual.Value, expected.Value)
		}
		actual.Value, expected.Value = nil, nil
		if actual != expected {
			t.Errorf("event %d: got %#v, want %#v", i, actual, expected)
		}
	}
}

func readSelectorCorpus(t *testing.T, name string, out any) {
	t.Helper()
	data, err := os.ReadFile(filepath.Join("..", "..", "conformance", name, "cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	if err := json.Unmarshal(data, out); err != nil {
		t.Fatal(err)
	}
}

func TestSelectorCorpus(t *testing.T) {
	var corpus struct {
		Version int
		Cases   []struct {
			ID         string
			Modes      []string
			Wire       string
			SymbolKeys bool
			Paths      []SelectorPath
			Events     []selectorEvent
		}
	}
	readSelectorCorpus(t, "selector", &corpus)
	if corpus.Version != 1 || len(corpus.Cases) == 0 {
		t.Fatal("missing selector v1 fixtures")
	}
	for _, fixture := range corpus.Cases {
		for _, path := range fixture.Paths {
			for i, part := range path {
				if index, ok := part.(float64); ok {
					path[i] = int(index)
				}
			}
		}
		for _, mode := range fixture.Modes {
			t.Run(fixture.ID+"/"+mode, func(t *testing.T) {
				opts := SelectorOptions{Operators: mode, SymbolKeys: fixture.SymbolKeys}
				for _, size := range []int{len(fixture.Wire), 1, 7} {
					for _, useBytes := range []bool{false, true} {
						got, err := collectSelector(t, opts, fixture.Paths, fixture.Wire, size, useBytes)
						if err != nil {
							t.Fatal(err)
						}
						assertSelectorEvents(t, got, fixture.Events)
					}
				}
			})
		}
	}
}

func TestSelectorAllProtocol08(t *testing.T) {
	var corpus protocol08File
	readSelectorCorpus(t, "protocol-0.8", &corpus)
	for _, fixture := range corpus.Cases {
		if fixture.Kind == "generate" {
			continue
		}
		t.Run(fixture.ID, func(t *testing.T) {
			opts := SelectorOptions{SymbolKeys: fixture.SymbolKeys}
			wire := fixture.Wire
			if wire == "" {
				wire = fixture.Prefix + fixture.Line
			}
			events, err := collectSelector(t, opts, []SelectorPath{nil}, wire, 3, true)
			if fixture.Kind != "parse" {
				var syntax *SyntaxError
				if !errors.As(err, &syntax) {
					t.Fatalf("expected syntax error, got %v", err)
				}
				return
			}
			if err != nil {
				t.Fatal(err)
			}
			value := decodeExpect(t, fixture.Expect)
			if len(events) == 0 || !valuesEqual(events[len(events)-1].Value, value) {
				t.Fatalf("got %#v, want final tree %#v", events, value)
			}
		})
	}
}

func TestSelectorAllOperatorsSeeOpenNamedArray(t *testing.T) {
	for _, op := range []string{"=rows>target", "!target"} {
		wire := ">\n>rows-\n>\n>target\nid:1\n" + op + "\nfound:true\n.\n"
		got, err := collectSelector(t, SelectorOptions{}, []SelectorPath{{"rows", 0, "target", "found"}}, wire, 1, true)
		if err != nil {
			t.Fatalf("%s: %v", op, err)
		}
		assertSelectorEvents(t, got, []selectorEvent{{0, 1, 8, "dot", true, false}})
	}
}

func TestSelectorAllBareDeleteShiftsIndexes(t *testing.T) {
	wire := ">\n>rows-\n:alpha\n:beta\n.\n@rows\n?0\n&\n.\n@rows\n?0\n&\n.\n"
	paths := []SelectorPath{{"rows", 0}, {"rows", 1}}
	got, err := collectSelector(t, SelectorOptions{}, paths, wire, 2, true)
	if err != nil {
		t.Fatal(err)
	}
	assertSelectorEvents(t, got, []selectorEvent{
		{0, 1, 5, "dot", "alpha", false}, {1, 1, 5, "dot", "beta", false},
		{0, 2, 9, "dot", "beta", false}, {1, 2, 9, "dot", nil, true}, {0, 3, 13, "dot", nil, true},
	})
}

func TestSelectorDataProjection(t *testing.T) {
	rng := rand.New(rand.NewSource(582))
	values := []any{nil, false, true, 42, -3.25, "", "01", "é😀\\\r\n:?"}
	scalar := func() any { return values[rng.Intn(len(values))] }
	object := func() map[string]any {
		return map[string]any{"name": scalar(), "nested": map[string]any{"1": scalar()}, "rows": []any{scalar(), map[string]any{"id": scalar()}}}
	}
	paths := []SelectorPath{{"profile", "name"}, {"profile", "nested", "1"}, {"profile", "rows", 2}, {"rows", 1, "rows", 1, "id"}, {"rows", 2, 1}, {"ignore", "name"}, {"profile", "rows", "id"}}
	for i := 0; i < 48; i++ {
		doc := map[string]any{"ignore": object(), "profile": object(), "rows": []any{scalar(), object(), []any{scalar(), scalar()}}}
		start, err := Encode(doc, EncodeOptions{DotPolicy: "none", TrailingNewline: true})
		if err != nil {
			t.Fatal(err)
		}
		wire := "\ufeff" + start + ".\n@profile>rows\n:append\n.\nprofile:gone\n.\n@profile>rows\nid:8"
		if i%2 == 0 {
			wire = strings.ReplaceAll(wire, "\n", "\r\n")
		}
		for _, pathSet := range [][]SelectorPath{paths, append([]SelectorPath{nil}, paths...)} {
			want, err := collectSelector(t, SelectorOptions{}, pathSet, wire, len(wire), false)
			if err != nil {
				t.Fatal(err)
			}
			got, err := collectSelector(t, SelectorOptions{Operators: "data"}, pathSet, wire, 1+rng.Intn(19), true)
			if err != nil {
				t.Fatal(err)
			}
			assertSelectorEvents(t, got, want)
		}
	}
}

func TestSelectorFraming(t *testing.T) {
	for _, mode := range []string{"all", "data"} {
		t.Run(mode, func(t *testing.T) {
			opts := SelectorOptions{Operators: mode}
			for _, tc := range []struct {
				wire string
				want []selectorEvent
			}{
				{"\r\n\r\n", nil},
				{".\n.\r\n\r", []selectorEvent{{0, 1, 1, "dot", map[string]any{}, false}, {0, 2, 2, "dot", map[string]any{}, false}}},
				{"\ufeff.\r#note\r", []selectorEvent{{0, 1, 1, "dot", map[string]any{}, false}, {0, 2, 2, "eof", map[string]any{}, false}}},
				{"\ufeff\ufeffa:1", []selectorEvent{{0, 1, 1, "eof", map[string]any{"\ufeffa": 1}, false}}},
				{"root:yes\r>obj\rvalue:é😀\\rnext", []selectorEvent{{0, 1, 3, "eof", map[string]any{"root": "yes", "obj": map[string]any{"value": "é😀\rnext"}}, false}}},
				{"\ufeff-\r\n:1\r\n-\r\n:true\r\n.\r", []selectorEvent{{0, 1, 5, "dot", []any{1, []any{true}}, false}}},
			} {
				for _, size := range []int{1, 2, 3, max(len(tc.wire), 1)} {
					got, err := collectSelector(t, opts, []SelectorPath{nil}, tc.wire, size, true)
					if err != nil {
						t.Fatal(err)
					}
					assertSelectorEvents(t, got, tc.want)
				}
			}
			for _, tc := range []struct {
				wire string
				line int
			}{
				{"\ufeff", 1}, {">\n>ignore\na:\\q\n", 3}, {">\n>ignore\na:trailing\\", 3},
				{">\n\r\nname:x\n", 2}, {">\n>bad label\n", 2}, {">\n>é:bad\n", 2},
				{">\n@missing>>key\n", 2}, {">\n:invalid\n", 2}, {">\n<\n", 2},
				{">\n>ignore-\n>named\n", 3}, {">\n>ignore\n-\n", 3}, {"-\n@key\n", 2},
			} {
				for _, size := range []int{1, len(tc.wire)} {
					_, err := collectSelector(t, opts, []SelectorPath{{"only"}}, tc.wire, size, true)
					var syntax *SyntaxError
					if !errors.As(err, &syntax) || syntax.Line != tc.line {
						t.Errorf("wire %q: expected syntax error on line %d, got %v", tc.wire, tc.line, err)
					}
				}
			}
		})
	}
}

func TestSelectorSnapshotsAndOwnedBytes(t *testing.T) {
	for _, mode := range []string{"all", "data"} {
		s := newTestSelector(t, SelectorOptions{Operators: mode})
		addTestSubscription(t, s, SelectorPath{"rows"}, SubscriptionOptions{OnValue: func(value any, _ SelectionContext) error {
			rows := value.([]any)
			rows[0].(map[string]any)["name"] = "changed"
			rows[0] = "changed"
			return nil
		}})
		var snapshots []any
		addTestSubscription(t, s, SelectorPath{"rows"}, SubscriptionOptions{OnValue: func(value any, _ SelectionContext) error {
			snapshots = append(snapshots, value)
			return nil
		}})
		part := []byte(">\n>rows-\nna")
		if err := s.PushBytes(part); err != nil {
			t.Fatal(err)
		}
		clear(part)
		part = []byte("me:é😀")
		if err := s.PushBytes(part); err != nil {
			t.Fatal(err)
		}
		clear(part)
		if err := feedTestSelector(s, "\n.\n@rows\n:null\n.", 1, true); err != nil {
			t.Fatal(err)
		}
		want := []any{[]any{map[string]any{"name": "é😀"}}, []any{map[string]any{"name": "é😀"}, nil}}
		if !reflect.DeepEqual(snapshots, want) {
			t.Fatalf("%s: got %#v, want %#v", mode, snapshots, want)
		}
	}
}

func requireSelectorError(t *testing.T, err error, code string, line int) *SelectorError {
	t.Helper()
	var failure *SelectorError
	if !errors.As(err, &failure) || failure.Code != code || failure.Line != line {
		t.Fatalf("want %s on line %d, got %v", code, line, err)
	}
	return failure
}

func TestSelectorUTF8(t *testing.T) {
	for _, mode := range []string{"all", "data"} {
		for _, tail := range []string{"\xff", "\xe4\xbd", "\xed\xa0\x80", "\xf0\x80\x80\x80", "\xe0\x80", "\xe4\xbd\n"} {
			wire := ">\nignore:" + tail
			_, err := collectSelector(t, SelectorOptions{Operators: mode}, []SelectorPath{{"only"}}, wire, 1, true)
			requireSelectorError(t, err, "utf8", 2)
		}
		// No callback from the bad decode window; its valid prefix stays private.
		wire := "keep:1\n.\n\xff"
		got, err := collectSelector(t, SelectorOptions{Operators: mode}, []SelectorPath{{"keep"}}, wire, len(wire), true)
		requireSelectorError(t, err, "utf8", 1)
		if len(got) != 0 {
			t.Fatalf("%s: decoded prefix was delivered: %v", mode, got)
		}
		// A multibyte rune that crosses an internal validation window is valid.
		wire = "note:" + strings.Repeat("x", selectorUTF8Window-7) + "😀\nkeep:yes\n."
		got, err = collectSelector(t, SelectorOptions{Operators: mode}, []SelectorPath{{"keep"}}, wire, len(wire), true)
		if err != nil {
			t.Fatal(err)
		}
		assertSelectorEvents(t, got, []selectorEvent{{0, 1, 3, "dot", "yes", false}})

		wire = "keep:1\n.\n#" + strings.Repeat("x", selectorUTF8Window) + "\nkeep:2\n.\n\xff"
		got, err = collectSelector(t, SelectorOptions{Operators: mode}, []SelectorPath{{"keep"}}, wire, len(wire), true)
		requireSelectorError(t, err, "utf8", 3)
		assertSelectorEvents(t, got, []selectorEvent{{0, 1, 2, "dot", 1, false}})
	}
}

func TestSelectorTypesAndHandlers(t *testing.T) {
	noOp := func(any, SelectionContext) error { return nil }
	for _, mode := range []string{"all", "data"} {
		t.Run(mode, func(t *testing.T) {
			s := newTestSelector(t, SelectorOptions{Operators: mode})
			var seen []any
			var failures []*SelectorError
			onValue := func(value any, _ SelectionContext) error { seen = append(seen, value); return nil }
			onError := func(err *SelectorError) error { failures = append(failures, err); return nil }
			addTestSubscription(t, s, SelectorPath{"price"}, SubscriptionOptions{Type: "number", OnValue: onValue, OnError: onError})
			addTestSubscription(t, s, SelectorPath{"price"}, SubscriptionOptions{Type: []any{types.TYPE["INT"], "number", "string"}, OnValue: onValue})
			addTestSubscription(t, s, SelectorPath{"rows"}, SubscriptionOptions{Type: "array<object<id:int,note:any>>", OnValue: onValue})
			wire := ">\nprice: 42\n>rows-\nid:1.0\n.\nprice:1.25\n.\n"
			if err := feedTestSelector(s, wire, 3, false); err != nil {
				t.Fatal(err)
			}
			rows := []any{map[string]any{"id": float64(1)}}
			if !reflect.DeepEqual(seen, []any{"42", rows, 1.25, 1.25, rows}) {
				t.Fatalf("seen %v", seen)
			}
			if len(failures) != 1 || failures[0].Code != "type" || failures[0].Phase != 1 || failures[0].Line != 5 || !slices.Equal(failures[0].Path, SelectorPath{"price"}) {
				t.Fatalf("wrong failures: %#v", failures)
			}

			for _, tc := range []struct{ token, typeName string }{
				{"null", "null"}, {"false", "boolean"}, {"", "string"}, {"-0", "int"},
				{"9007199254740991", "int"}, {"9007199254740992", "float"}, {"9223372036854775808", "float"},
			} {
				s := newTestSelector(t, SelectorOptions{Operators: mode})
				addTestSubscription(t, s, SelectorPath{"v"}, SubscriptionOptions{Type: tc.typeName, OnValue: noOp})
				if err := feedTestSelector(s, "v:"+tc.token, 3, true); err != nil {
					t.Errorf("%s as %s: %v", tc.token, tc.typeName, err)
				}
			}
			for _, tc := range []struct{ token, typeName string }{{"1e999", "number"}, {"1.0", "float"}, {"9007199254740992", "int"}} {
				s := newTestSelector(t, SelectorOptions{Operators: mode})
				addTestSubscription(t, s, SelectorPath{"v"}, SubscriptionOptions{Type: tc.typeName, OnValue: noOp})
				requireSelectorError(t, feedTestSelector(s, "v:"+tc.token, 4, true), "type", 1)
			}
		})
	}
}

func TestSelectorCallbacks(t *testing.T) {
	for _, mode := range []string{"all", "data"} {
		t.Run(mode, func(t *testing.T) {
			s := newTestSelector(t, SelectorOptions{Operators: mode})
			path := SelectorPath{"meta"}
			var got []any
			var failures []string
			onError := func(err *SelectorError) error {
				failures = append(failures, fmt.Sprintf("%s:%d", err.Code, err.Phase))
				err.Path[0] = "mutated from OnError"
				return nil
			}
			addTestSubscription(t, s, path, SubscriptionOptions{
				Type: "object", Constant: "verify",
				Map: func(value any, ctx SelectionContext) (any, error) {
					ctx.Path[0] = "mutated from Map"
					obj := value.(map[string]any)
					prior := obj["version"]
					obj["version"] = "local"
					return prior, nil
				},
				OnValue: func(value any, ctx SelectionContext) error {
					if ctx.Path[0] != "meta" {
						t.Fatalf("mutable context leaked: %v", ctx.Path)
					}
					got = append(got, value)
					return nil
				},
				OnError: onError,
			})
			path[0] = "mutated original path"
			addTestSubscription(t, s, SelectorPath{"meta", "version"}, SubscriptionOptions{
				Constant: "verify", OnValue: func(any, SelectionContext) error { return nil }, OnError: onError,
			})
			wire := ">\n>meta\nversion:1\nname:a\n.\nmeta:gone\n.\n>meta\nname:a\nversion:1.0\n.\n@meta\nversion:2\n.\n@meta\nversion:1"
			if err := feedTestSelector(s, wire, 4, true); err != nil {
				t.Fatal(err)
			}
			if !reflect.DeepEqual(got, []any{int64(1), float64(1), int64(1)}) || !slices.Equal(failures, []string{"type:2", "constant:2", "constant:4", "constant:4"}) {
				t.Fatalf("got %v, failures %v", got, failures)
			}
		})
	}
}

func TestSelectorFirstAndErrors(t *testing.T) {
	for _, mode := range []string{"all", "data"} {
		t.Run(mode, func(t *testing.T) {
			s := newTestSelector(t, SelectorOptions{Operators: mode})
			cause := errors.New("temporary failure")
			var seen []string
			addTestSubscription(t, s, SelectorPath{"name"}, SubscriptionOptions{
				Take: "first",
				Map: func(value any, _ SelectionContext) (any, error) {
					if value == "bad" {
						panic(cause)
					}
					return value, nil
				},
				OnError: func(err *SelectorError) error {
					if !errors.Is(requireSelectorError(t, err, "handler", 2), cause) {
						t.Fatalf("handler cause lost: %v", err)
					}
					seen = append(seen, err.Code)
					return nil
				},
				OnValue: func(value any, _ SelectionContext) error { seen = append(seen, "first:"+value.(string)); return nil },
			})
			addTestSubscription(t, s, SelectorPath{"name"}, SubscriptionOptions{
				OnValue: func(value any, _ SelectionContext) error { seen = append(seen, value.(string)); return nil },
			})
			if err := feedTestSelector(s, "name:bad\n.\nname:ok\n.\nname:new\n.\n", 7, false); err != nil {
				t.Fatal(err)
			}
			if !slices.Equal(seen, []string{"handler", "bad", "first:ok", "ok", "new"}) {
				t.Fatalf("seen %v", seen)
			}
			s = newTestSelector(t, SelectorOptions{Operators: mode})
			addTestSubscription(t, s, SelectorPath{"name"}, SubscriptionOptions{OnValue: func(any, SelectionContext) error { return s.Push("name:bad") }})
			err := requireSelectorError(t, s.Push("name:ok\n.\n"), "handler", 2)
			requireSelectorError(t, err.Unwrap(), "busy", 2)
			requireSelectorError(t, s.Finish(), "closed", 2)

			s = newTestSelector(t, SelectorOptions{Operators: mode})
			addTestSubscription(t, s, SelectorPath{"name"}, SubscriptionOptions{
				OnValue: func(any, SelectionContext) error { return cause },
				OnError: func(*SelectorError) error { return fmt.Errorf("report failed: %w", cause) },
			})
			failure := requireSelectorError(t, feedTestSelector(s, "name:ok", 4, true), "handler", 1)
			if !errors.Is(failure, cause) || failure.Message != "onError callback failed" {
				t.Fatalf("onError failure: %v", failure)
			}
		})
	}
}

func TestSelectorOptionsAndUnsupported(t *testing.T) {
	if _, err := NewXaiopSelector(SelectorOptions{Operators: "auto"}); err == nil {
		t.Fatal("accepted invalid mode")
	}
	s := newTestSelector(t, SelectorOptions{})
	fn := func(any, SelectionContext) error { return nil }
	for _, path := range []SelectorPath{{-1}, {1.5}, {nil}} {
		if err := s.Subscribe(path, SubscriptionOptions{OnValue: fn}); err == nil {
			t.Fatalf("accepted invalid path: %v", path)
		}
	}
	for _, opts := range []SubscriptionOptions{
		{}, {OnValue: fn, Take: "last"}, {OnValue: fn, Constant: "trust"}, {OnValue: fn, Type: []any{}},
		{OnValue: fn, Type: "unknown"}, {OnValue: fn, Take: "first", Constant: "verify"}, {OnValue: fn, Type: []any{map[string]any{}, 4}},
		{OnValue: fn, Type: map[string]any{"kind": "object", "fields": 4}},
	} {
		if err := s.Subscribe(nil, opts); err == nil {
			t.Fatalf("accepted invalid options: %#v", opts)
		}
	}
	if err := s.PushBytes(nil); err != nil {
		t.Fatal(err)
	}
	addTestSubscription(t, s, nil, SubscriptionOptions{OnValue: fn})
	if err := s.Push("name:x"); err != nil {
		t.Fatal(err)
	}
	if s.PushBytes([]byte{'\n'}) == nil || s.Subscribe(nil, SubscriptionOptions{OnValue: fn}) == nil {
		t.Fatal("accepted a mixed input or late registration")
	}
	if err := s.Finish(); err != nil {
		t.Fatal(err)
	}
	requireSelectorError(t, s.Push("x:2"), "closed", 1)

	for _, op := range []string{"=items", "!items", "?0", "&items", "+0", "~keep>>other", "^keep>>other", "%keep>other", "'addr value", ">'addr", "@items>?0", "@items>'addr"} {
		s := newTestSelector(t, SelectorOptions{Operators: "data"})
		var seen []any
		addTestSubscription(t, s, SelectorPath{"keep"}, SubscriptionOptions{
			OnValue: func(value any, _ SelectionContext) error { seen = append(seen, value); return nil },
			OnError: func(err *SelectorError) error { t.Fatalf("wire error reached subscription: %v", err); return nil },
		})
		wire := ">\nkeep:1\n.\n>items-\n" + op + "\n"
		requireSelectorError(t, feedTestSelector(s, wire, 1, true), "unsupported-operator", 5)
		if !reflect.DeepEqual(seen, []any{int64(1)}) {
			t.Fatalf("%s: seen %v", op, seen)
		}
		requireSelectorError(t, s.Finish(), "closed", 5)
	}
}

func TestSelectorDataReentryAndOverwrite(t *testing.T) {
	for _, mode := range []string{"all", "data"} {
		// The unselected array is overwritten with a scalar, so the later @
		// must create an object. An unescaped symbol-shaped name is legal after >.
		wire := ">\n>profile\nnames:ignore\nname:ok\n>other-\n:old\n.\n@profile\nother:replace\n@profile>other\n>nested\n<\n<\nname:final\n.\n>__proto__\n>!private\nx:null\n.\n@__proto__>!private\nx:2"
		paths := []SelectorPath{{"profile", "name"}, {"__proto__", "!private", "x"}, {"toString"}}
		got, err := collectSelector(t, SelectorOptions{Operators: mode}, paths, wire, 1, true)
		if err != nil {
			t.Fatal(err)
		}
		assertSelectorEvents(t, got, []selectorEvent{
			{0, 1, 7, "dot", "ok", false}, {0, 2, 15, "dot", "final", false},
			{0, 3, 19, "dot", "final", false}, {1, 3, 19, "dot", nil, false},
			{0, 4, 21, "eof", "final", false}, {1, 4, 21, "eof", 2, false},
		})
	}
}

func TestSelectorDataRetiresOverlaps(t *testing.T) {
	for _, first := range [][]SelectorPath{
		{{"rows", 0}, {"rows", 1}, {"rows"}}, {{"rows"}, {"rows", 1}, {"rows", 0}},
	} {
		s := newTestSelector(t, SelectorOptions{Operators: "data"})
		for _, path := range first {
			addTestSubscription(t, s, path, SubscriptionOptions{Take: "first", OnValue: func(any, SelectionContext) error { return nil }})
		}
		var seen []any
		for _, path := range []SelectorPath{{"rows", 2, "name"}, {"rows", 3}, {"rows", 4}} {
			addTestSubscription(t, s, path, SubscriptionOptions{OnValue: func(v any, _ SelectionContext) error { seen = append(seen, v); return nil }})
		}
		if err := s.Push(">\n>rows-\nfirst:1\n-\n:null\n<\n>\nname:a\n<\n.\n"); err != nil {
			t.Fatal(err)
		}
		rows := s.data.root.fields["rows"].(*selectorDataNode)
		if rows.dense != nil || len(rows.sparse) != 1 || rows.length != 3 || len(s.subs) != 3 {
			t.Fatalf("retired array still holds payload: %#v", rows)
		}
		if err := feedTestSelector(s, "@rows\nname:b\n.\n@rows\n:null\n.", 1, false); err != nil {
			t.Fatal(err)
		}
		if !reflect.DeepEqual(seen, []any{"a", "a", map[string]any{"name": "b"}, "a", map[string]any{"name": "b"}, nil}) {
			t.Fatalf("retired array corrupted later results: %v", seen)
		}
	}
}

func TestSelectorDataKeepsShapeNotPayload(t *testing.T) {
	s := newTestSelector(t, SelectorOptions{Operators: "data"})
	var seen []any
	addTestSubscription(t, s, nil, SubscriptionOptions{Take: "first", OnValue: func(v any, _ SelectionContext) error {
		seen = append(seen, v)
		return nil
	}})
	addTestSubscription(t, s, SelectorPath{"rows", 8193, "name"}, SubscriptionOptions{OnValue: func(v any, _ SelectionContext) error {
		seen = append(seen, v)
		return nil
	}})
	if err := s.Push(">\n>unused-\n:original\n.\n@unused\n:still-array\n.\n>rows-\n" + strings.Repeat(">\n>extra-\n:ignore\n<\n<\n", 8193)); err != nil {
		t.Fatal(err)
	}
	rows := s.data.root.fields["rows"].(*selectorDataNode)
	unused := s.data.root.fields["unused"].(*selectorDataNode)
	if rows.length != 8193 || rows.sparse != nil || unused.length != 2 || unused.dense != nil || unused.sparse != nil {
		t.Fatalf("unexpected structure: rows %#v, unused %#v", rows, unused)
	}
	if err := feedTestSelector(s, ">\nname:found\n.\n", 2, false); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(seen, []any{map[string]any{"unused": []any{"original"}}, "found"}) {
		t.Fatalf("seen %v", seen)
	}
}

func TestSelectorDataSkippedPayloadMemory(t *testing.T) {
	s := newTestSelector(t, SelectorOptions{Operators: "data"})
	var seen []any
	addTestSubscription(t, s, SelectorPath{"name"}, SubscriptionOptions{
		Take: "first", OnValue: func(v any, _ SelectionContext) error { seen = append(seen, v); return nil },
	})
	chunk := []byte(strings.Repeat("1", 128*1024))
	var before, after runtime.MemStats
	runtime.ReadMemStats(&before)
	for _, head := range []string{">\nname:ok\nignore:", "\n.\nname:", "\n#annotation:"} {
		if err := s.PushBytes([]byte(head)); err != nil {
			t.Fatal(err)
		}
		for i := 0; i < 640; i++ {
			if err := s.PushBytes(chunk); err != nil {
				t.Fatal(err)
			}
		}
		if s.parts.Len() != 0 {
			t.Fatal("unselected line payload was buffered")
		}
	}
	if err := s.Finish(); err != nil {
		t.Fatal(err)
	}
	runtime.ReadMemStats(&after)
	if allocated := after.TotalAlloc - before.TotalAlloc; allocated > 2*1024*1024 {
		t.Fatalf("240 MiB of skipped content allocated %d bytes", allocated)
	}
	if !reflect.DeepEqual(seen, []any{"ok"}) {
		t.Fatalf("seen %v", seen)
	}
}

func BenchmarkSelectorSparse(b *testing.B) {
	wire := []byte(">\n>rows-\n" + strings.Repeat(">\nmessage:"+strings.Repeat("x", 96)+"\\nworld\ncount:27\n<\n", 4096) + ":yes\n.\n")
	for _, mode := range []string{"all", "data"} {
		b.Run(mode, func(b *testing.B) {
			b.SetBytes(int64(len(wire)))
			b.ReportAllocs()
			for i := 0; i < b.N; i++ {
				s := newTestSelector(b, SelectorOptions{Operators: mode})
				delivered := false
				addTestSubscription(b, s, SelectorPath{"rows", 4096}, SubscriptionOptions{
					OnValue: func(value any, _ SelectionContext) error {
						if value != "yes" {
							b.Fatalf("selected value %#v", value)
						}
						delivered = true
						return nil
					},
				})
				for start := 0; start < len(wire); start += 16 * 1024 {
					if err := s.PushBytes(wire[start:min(start+16*1024, len(wire))]); err != nil {
						b.Fatal(err)
					}
				}
				if err := s.Finish(); err != nil {
					b.Fatal(err)
				}
				if !delivered {
					b.Fatal("no delivery")
				}
			}
		})
	}
}
