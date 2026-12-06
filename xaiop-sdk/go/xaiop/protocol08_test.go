package xaiop

import (
	"encoding/json"
	"os"
	"path/filepath"
	"testing"
)

type protocol08File struct {
	Cases []protocol08Case `json:"cases"`
}

type protocol08Case struct {
	ID         string          `json:"id"`
	Kind       string          `json:"kind"`
	Wire       string          `json:"wire"`
	Prefix     string          `json:"prefix"`
	Line       string          `json:"line"`
	SymbolKeys bool            `json:"symbolKeys"`
	Expect     json.RawMessage `json:"expect"`
	ExpectWire string          `json:"expectWire"`
	Error      bool            `json:"error"`
	Cursor     json.RawMessage `json:"cursor"`
	Named      json.RawMessage `json:"named"`
	Statement  json.RawMessage `json:"statement"`
	Event      json.RawMessage `json:"event"`
	Absolute   json.RawMessage `json:"absolute"`
}

type cursorExpect struct {
	Path   []any  `json:"path"`
	Kind   string `json:"kind"`
	Length int    `json:"length"`
}

func TestProtocol08(t *testing.T) {
	raw, err := os.ReadFile(filepath.Join("..", "..", "conformance", "protocol-0.8", "cases.json"))
	if err != nil {
		t.Fatal(err)
	}
	var doc protocol08File
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	if len(doc.Cases) == 0 {
		t.Fatal("no protocol 0.8 cases")
	}
	for _, c := range doc.Cases {
		c := c
		t.Run(c.ID, func(t *testing.T) {
			opts := ParseOptions{SymbolKeys: c.SymbolKeys}
			comp := CompileOptions{SymbolKeys: c.SymbolKeys}
			switch c.Kind {
			case "generate":
				checkGenerate(t, c, comp, opts)
			case "parse_error":
				_, err := ParseWithOptions(c.Wire, opts)
				if err == nil {
					t.Fatal("expected syntax error")
				}
				if _, ok := err.(*SyntaxError); !ok {
					t.Fatalf("want SyntaxError, got %T", err)
				}
			case "rollback":
				checkRollback(t, c, opts)
			case "parse":
				checkParse(t, c, opts)
			default:
				t.Fatalf("unknown kind %s", c.Kind)
			}
		})
	}
}

func TestLineKinds08(t *testing.T) {
	if ClassifyLine("+2") != "insert" || ClassifyLine("~a>>b") != "move" || ClassifyLine("^a>>b") != "copy" || ClassifyLine("%a>b") != "rename" {
		t.Fatalf("new kinds: + %s ~ %s ^ %s %% %s", ClassifyLine("+2"), ClassifyLine("~a>>b"), ClassifyLine("^a>>b"), ClassifyLine("%a>b"))
	}
	if ClassifyLine("+2:x") != "content" || ClassifyLine("+count:1") != "content" || ClassifyLine("'k:v") != "content" {
		t.Fatalf("colon lines must stay content: %s %s %s", ClassifyLine("+2:x"), ClassifyLine("+count:1"), ClassifyLine("'k:v"))
	}
	if ClassifyLine("'item value") != "other" {
		t.Fatalf("'item value kind = %s", ClassifyLine("'item value"))
	}
	if ClassifyLine("?'item") != "operator" || ClassifyLine("?") != "operator" {
		t.Fatal("old operator kind changed")
	}
	if got := classifyByteLine("+2"); got.kind != "insert" {
		t.Fatalf("byte kind +2 = %s", got.kind)
	}
	if got := classifyByteLine("+2:x"); got.kind != "content" {
		t.Fatalf("byte kind +2:x = %s", got.kind)
	}
	if got := classifyByteLine("'k:v"); got.kind != "content" {
		t.Fatalf("byte kind 'k:v = %s", got.kind)
	}
}

func checkParse(t *testing.T, c protocol08Case, opts ParseOptions) {
	t.Helper()
	parsed, err := ParseWithOptions(c.Wire, opts)
	if err != nil {
		t.Fatal(err)
	}
	expect := decodeExpect(t, c.Expect)
	if !valuesEqual(Materialize(parsed), expect) {
		t.Fatalf("tree mismatch\ngot %#v\nwant %#v", Materialize(parsed), expect)
	}
	live := NewLiveParserWithOptions(opts)
	live.FeedText(c.Wire)
	got, err := live.Value()
	if err != nil {
		t.Fatal(err)
	}
	if !valuesEqual(Materialize(got), expect) {
		t.Fatalf("live tree mismatch\ngot %#v", Materialize(got))
	}
	if len(c.Cursor) > 0 && string(c.Cursor) != "null" {
		infos, err := live.CursorInfos()
		if err != nil {
			t.Fatal(err)
		}
		if !cursorsEqual(t, infos, c.Cursor) {
			t.Fatalf("cursor mismatch\ngot %#v\nwant %s", infos, c.Cursor)
		}
	}
}

func checkRollback(t *testing.T, c protocol08Case, opts ParseOptions) {
	t.Helper()
	live := NewLiveParserWithOptions(opts)
	if c.Prefix != "" {
		live.FeedText(c.Prefix)
	}
	if live.err != nil {
		t.Fatal(live.err)
	}
	before, err := live.Value()
	if err != nil {
		t.Fatal(err)
	}
	beforeCur, err := live.CursorInfos()
	if err != nil {
		t.Fatal(err)
	}
	if err := live.p.feedLineFast(c.Line); err == nil {
		t.Fatal("expected syntax error")
	} else if _, ok := err.(*SyntaxError); !ok {
		t.Fatalf("want SyntaxError, got %T", err)
	}
	after, err := live.Value()
	if err != nil {
		t.Fatal(err)
	}
	expect := decodeExpect(t, c.Expect)
	if !valuesEqual(Materialize(before), expect) || !valuesEqual(Materialize(after), expect) {
		t.Fatalf("rollback tree\nbefore %#v\nafter %#v\nwant %#v", Materialize(before), Materialize(after), expect)
	}
	infos, err := live.CursorInfos()
	if err != nil {
		t.Fatal(err)
	}
	if len(c.Cursor) > 0 && string(c.Cursor) != "null" {
		if !cursorsEqual(t, infos, c.Cursor) {
			t.Fatalf("cursor mismatch\ngot %#v\nwant %s", infos, c.Cursor)
		}
		return
	}
	if !sameCursors(beforeCur, infos) {
		t.Fatalf("cursor moved\nbefore %#v\nafter %#v", beforeCur, infos)
	}
}

func checkGenerate(t *testing.T, c protocol08Case, comp CompileOptions, opts ParseOptions) {
	t.Helper()
	if len(c.Absolute) > 0 && string(c.Absolute) != "null" {
		val, err := DecodeJSONOrdered(c.Absolute)
		if err != nil {
			t.Fatal(err)
		}
		wire, err := EncodeAbsolute(val, comp)
		if err != nil {
			t.Fatal(err)
		}
		if wire != c.ExpectWire {
			t.Fatalf("absolute wire\ngot %q\nwant %q", wire, c.ExpectWire)
		}
		parsed, err := ParseWithOptions(wire, opts)
		if err != nil {
			t.Fatal(err)
		}
		if !valuesEqual(Materialize(parsed), decodeExpect(t, c.Expect)) {
			t.Fatalf("absolute tree %#v", Materialize(parsed))
		}
		return
	}
	named, err := decodeOps(c.Named)
	if err != nil {
		t.Fatal(err)
	}
	var statement Statement
	if err := json.Unmarshal(c.Statement, &statement); err != nil {
		t.Fatal(err)
	}
	runNamed := func() (string, error) { return CompileOps(named, comp) }
	runStatement := func() (string, error) { return CompileStatement(statement, comp) }
	var runEvent func() (string, error)
	if len(c.Event) > 0 && string(c.Event) != "null" {
		events, err := decodeChanges(c.Event)
		if err != nil {
			t.Fatal(err)
		}
		runEvent = func() (string, error) { return CompileChanges(events, comp) }
	}
	if c.Error {
		if _, err := runNamed(); err == nil {
			t.Fatal("named should fail")
		} else if _, ok := err.(*EncodeError); !ok {
			t.Fatalf("named error %T", err)
		}
		if _, err := runStatement(); err == nil {
			t.Fatal("statement should fail")
		} else if _, ok := err.(*EncodeError); !ok {
			t.Fatalf("statement error %T", err)
		}
		if runEvent != nil {
			if _, err := runEvent(); err == nil {
				t.Fatal("event should fail")
			} else if _, ok := err.(*EncodeError); !ok {
				t.Fatalf("event error %T", err)
			}
		}
		return
	}
	wires := []string{}
	for _, run := range []func() (string, error){runNamed, runStatement} {
		wire, err := run()
		if err != nil {
			t.Fatal(err)
		}
		wires = append(wires, wire)
	}
	if runEvent != nil {
		wire, err := runEvent()
		if err != nil {
			t.Fatal(err)
		}
		wires = append(wires, wire)
	}
	for _, wire := range wires {
		if wire != c.ExpectWire {
			t.Fatalf("wire\ngot %q\nwant %q", wire, c.ExpectWire)
		}
	}
	parsed, err := ParseWithOptions(c.Prefix+c.ExpectWire, opts)
	if err != nil {
		t.Fatalf("parse generated: %v\nwire %q", err, c.Prefix+c.ExpectWire)
	}
	if !valuesEqual(Materialize(parsed), decodeExpect(t, c.Expect)) {
		t.Fatalf("generated tree\ngot %#v\nwant %s", Materialize(parsed), c.Expect)
	}
}

func decodeExpect(t *testing.T, raw json.RawMessage) any {
	t.Helper()
	var expect any
	if err := json.Unmarshal(raw, &expect); err != nil {
		t.Fatal(err)
	}
	return expect
}

func decodeOps(raw json.RawMessage) ([]Op, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	if raw[0] == '[' {
		var ops []Op
		err := json.Unmarshal(raw, &ops)
		return ops, err
	}
	var op Op
	if err := json.Unmarshal(raw, &op); err != nil {
		return nil, err
	}
	return []Op{op}, nil
}

func decodeChanges(raw json.RawMessage) ([]Change, error) {
	if len(raw) == 0 || string(raw) == "null" {
		return nil, nil
	}
	if raw[0] == '[' {
		var events []Change
		err := json.Unmarshal(raw, &events)
		return events, err
	}
	var event Change
	if err := json.Unmarshal(raw, &event); err != nil {
		return nil, err
	}
	return []Change{event}, nil
}

func cursorsEqual(t *testing.T, got []CursorInfo, raw json.RawMessage) bool {
	t.Helper()
	var want []cursorExpect
	if err := json.Unmarshal(raw, &want); err != nil {
		t.Fatal(err)
	}
	if len(got) != len(want) {
		return false
	}
	for i := range got {
		if got[i].Kind != want[i].Kind || got[i].Length != want[i].Length {
			return false
		}
		if !valuesEqual(got[i].Path, want[i].Path) {
			return false
		}
	}
	return true
}

func sameCursors(a, b []CursorInfo) bool {
	if len(a) != len(b) {
		return false
	}
	for i := range a {
		if a[i].Kind != b[i].Kind || a[i].Length != b[i].Length || !valuesEqual(a[i].Path, b[i].Path) {
			return false
		}
	}
	return true
}
