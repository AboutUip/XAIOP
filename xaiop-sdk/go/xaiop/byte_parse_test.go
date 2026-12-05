package xaiop

import (
	"bytes"
	"encoding/hex"
	"encoding/json"
	"math"
	"os"
	"path/filepath"
	"reflect"
	"runtime"
	"sort"
	"strconv"
	"strings"
	"testing"
)

func loadByteCorpus(t *testing.T) map[string]any {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("caller")
	}
	path := filepath.Join(filepath.Dir(file), "..", "..", "conformance", "byte-parse", "cases.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var doc map[string]any
	if err := json.Unmarshal(raw, &doc); err != nil {
		t.Fatal(err)
	}
	return doc
}

func canon(v any) string {
	if v == nil {
		return "null"
	}
	switch t := v.(type) {
	case *Fragment:
		if t == nil {
			return "null"
		}
		return canon(map[string]any{"$fragment": t.Entries})
	case bool:
		if t {
			return "true"
		}
		return "false"
	case string:
		return jsonString(t)
	case int:
		return strconv.Itoa(t)
	case int64:
		return strconv.FormatInt(t, 10)
	case float64:
		if !math.IsInf(t, 0) && t == math.Trunc(t) && math.Abs(t) < 9e15 {
			return strconv.FormatInt(int64(t), 10)
		}
		return jsonStringNumber(t)
	case float32:
		return canon(float64(t))
	}
	rv := reflect.ValueOf(v)
	switch rv.Kind() {
	case reflect.Slice, reflect.Array:
		var b bytes.Buffer
		b.WriteByte('[')
		for i := 0; i < rv.Len(); i++ {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(canon(rv.Index(i).Interface()))
		}
		b.WriteByte(']')
		return b.String()
	case reflect.Map:
		keys := rv.MapKeys()
		names := make([]string, len(keys))
		for i, k := range keys {
			names[i] = k.String()
		}
		sort.Strings(names)
		var b bytes.Buffer
		b.WriteByte('{')
		for i, name := range names {
			if i > 0 {
				b.WriteByte(',')
			}
			b.WriteString(jsonString(name))
			b.WriteByte(':')
			b.WriteString(canon(rv.MapIndex(reflect.ValueOf(name)).Interface()))
		}
		b.WriteByte('}')
		return b.String()
	case reflect.Pointer:
		if rv.IsNil() {
			return "null"
		}
		return canon(rv.Elem().Interface())
	default:
		panic("canon " + rv.Type().String())
	}
}

func jsonString(s string) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	if err := enc.Encode(s); err != nil {
		panic(err)
	}
	out := buf.Bytes()
	return string(out[:len(out)-1])
}

func jsonStringNumber(f float64) string {
	b, err := json.Marshal(f)
	if err != nil {
		panic(err)
	}
	return string(b)
}

func asInt(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	case int64:
		return int(n)
	default:
		panic("int")
	}
}

func hexAll(steps []any) string {
	var b bytes.Buffer
	for _, step := range steps {
		for _, h := range step.(map[string]any)["chunksHex"].([]any) {
			b.WriteString(h.(string))
		}
	}
	return b.String()
}

func projectCanon(events []map[string]any) string {
	var structural []any
	var texts []map[string]any
	for _, ev := range events {
		if ev["type"] == "error" {
			continue
		}
		if ev["type"] == "content-text" {
			key := canon([]any{ev["key"], ev["paths"]})
			if len(texts) > 0 && texts[len(texts)-1]["key"] == key {
				texts[len(texts)-1]["text"] = texts[len(texts)-1]["text"].(string) + ev["text"].(string)
			} else {
				texts = append(texts, map[string]any{"key": key, "text": ev["text"]})
			}
		} else {
			structural = append(structural, ev)
		}
	}
	return canon(structural) + "|" + canon(texts)
}

func TestByteCorpus(t *testing.T) {
	doc := loadByteCorpus(t)
	if asInt(doc["version"]) != 1 {
		t.Fatalf("version %v", doc["version"])
	}
	cases := doc["cases"].([]any)
	if len(cases) < 90 {
		t.Fatalf("cases %d", len(cases))
	}
	for _, item := range cases {
		entry := item.(map[string]any)
		name := entry["name"].(string)
		symbolKeys, _ := entry["symbolKeys"].(bool)
		demux, _ := entry["demuxControl"].(bool)
		recover, _ := entry["recover"].(string)
		if recover == "" {
			recover = "off"
		}
		modes := entry["modes"].([]any)
		steps := entry["steps"].([]any)
		for _, modeV := range modes {
			mode := modeV.(string)
			parser := NewXaiopByteParserRecover(mode, symbolKeys, demux, recover)
			parser.RetainEvents()
			for _, stepV := range steps {
				step := stepV.(map[string]any)
				start := len(parser.Events())
				var gotErr *XaiopByteError
				for _, hexText := range step["chunksHex"].([]any) {
					raw, err := hex.DecodeString(hexText.(string))
					if err != nil {
						t.Fatal(err)
					}
					if _, err := parser.Push(raw); err != nil {
						var be *XaiopByteError
						if !errorsAs(err, &be) {
							t.Fatalf("%s: %v", name, err)
						}
						gotErr = be
						break
					}
				}
				if gotErr == nil && step["finish"] == true {
					if _, err := parser.Finish(); err != nil {
						var be *XaiopByteError
						if !errorsAs(err, &be) {
							t.Fatalf("%s: %v", name, err)
						}
						gotErr = be
					}
				}
				got := parser.Events()[start:]
				if cGot, cWant := canon(got), canon(step["events"]); cGot != cWant {
					t.Fatalf("%s %s\n got %s\nwant %s", name, mode, cGot, cWant)
				}
				if errObj, ok := step["error"].(map[string]any); ok && errObj != nil {
					if gotErr == nil {
						t.Fatalf("%s: missing error", name)
					}
					if gotErr.Code != errObj["code"] {
						t.Fatalf("%s code %s", name, gotErr.Code)
					}
					if gotErr.Line == nil || *gotErr.Line != asInt(errObj["line"]) {
						t.Fatalf("%s line %v", name, gotErr.Line)
					}
				} else if gotErr != nil {
					t.Fatalf("%s unexpected %s %v", name, gotErr.Code, gotErr.Line)
				}
			}
			if _, ok := entry["tree"]; ok && mode == byteModeAddressable {
				val, err := parser.Value()
				if err != nil {
					t.Fatalf("%s value: %v", name, err)
				}
				if cGot, cWant := canon(val), canon(entry["tree"]); cGot != cWant {
					t.Fatalf("%s tree\n got %s\nwant %s", name, cGot, cWant)
				}
			}
		}
		if recover == "off" {
			for _, stepV := range steps {
				for _, ev := range stepV.(map[string]any)["events"].([]any) {
					typ, _ := ev.(map[string]any)["type"].(string)
					if typ == "recover" || typ == "content-cancel" {
						t.Fatalf("%s strict event %s", name, typ)
					}
				}
			}
		}
		if name == "guess-legal-untouched" {
			for _, stepV := range steps {
				for _, ev := range stepV.(map[string]any)["events"].([]any) {
					if ev.(map[string]any)["type"] == "recover" {
						t.Fatalf("%s rewrote a legal line", name)
					}
				}
			}
		}
		if name == "structure-drop-escape" {
			cancel := false
			for _, ev := range steps[0].(map[string]any)["events"].([]any) {
				if ev.(map[string]any)["type"] == "content-cancel" {
					cancel = true
				}
			}
			if !cancel {
				t.Fatalf("%s missing content-cancel", name)
			}
		}
		if entry["compareParseSync"] == true && hasMode(modes, byteModeAddressable) {
			wire := string(mustHex(t, hexAll(steps)))
			var parsed any
			var err error
			if symbolKeys {
				parsed, err = ParseWithOptions(wire, ParseOptions{SymbolKeys: true})
			} else {
				parsed, err = Parse(wire)
			}
			if err != nil {
				t.Fatalf("%s parse: %v", name, err)
			}
			if cGot, cWant := canon(parsed), canon(entry["tree"]); cGot != cWant {
				t.Fatalf("%s parseSync\n got %s\nwant %s", name, cGot, cWant)
			}
		}
		if entry["expectParseSyncError"] == true {
			wire := string(mustHex(t, hexAll(steps)))
			var err error
			if symbolKeys {
				_, err = ParseWithOptions(wire, ParseOptions{SymbolKeys: true})
			} else {
				_, err = Parse(wire)
			}
			if err == nil {
				t.Fatalf("%s: parseSync should fail", name)
			}
			if _, ok := err.(*SyntaxError); !ok {
				t.Fatalf("%s: %T %v", name, err, err)
			}
		}
		if entry["splitStable"] == true {
			raw := mustHex(t, hexAll(steps))
			finish := steps[len(steps)-1].(map[string]any)["finish"] == true
			for _, modeV := range modes {
				mode := modeV.(string)
				whole := NewXaiopByteParserRecover(mode, symbolKeys, demux, recover)
				whole.RetainEvents()
				split := NewXaiopByteParserRecover(mode, symbolKeys, demux, recover)
				split.RetainEvents()
				for _, stepV := range steps {
					step := stepV.(map[string]any)
					for _, hexText := range step["chunksHex"].([]any) {
						chunk := mustHex(t, hexText.(string))
						if _, err := whole.Push(chunk); err != nil {
							t.Fatalf("%s whole: %v", name, err)
						}
					}
				}
				if finish {
					if _, err := whole.Finish(); err != nil {
						t.Fatalf("%s whole finish: %v", name, err)
					}
				}
				for i := range raw {
					if _, err := split.Push(raw[i : i+1]); err != nil {
						t.Fatalf("%s split: %v", name, err)
					}
				}
				if finish {
					if _, err := split.Finish(); err != nil {
						t.Fatalf("%s split finish: %v", name, err)
					}
				}
				if projectCanon(whole.Events()) != projectCanon(split.Events()) {
					t.Fatalf("%s %s split\n whole %s\n split %s", name, mode, projectCanon(whole.Events()), projectCanon(split.Events()))
				}
				if mode == byteModeAddressable {
					wv, err := whole.Value()
					if err != nil {
						t.Fatal(err)
					}
					sv, err := split.Value()
					if err != nil {
						t.Fatal(err)
					}
					if canon(wv) != canon(sv) {
						t.Fatalf("%s split tree\n %s\n %s", name, canon(wv), canon(sv))
					}
				}
			}
		}
	}
}

func hasMode(modes []any, mode string) bool {
	for _, m := range modes {
		if m.(string) == mode {
			return true
		}
	}
	return false
}

func mustHex(t *testing.T, s string) []byte {
	t.Helper()
	raw, err := hex.DecodeString(s)
	if err != nil {
		t.Fatal(err)
	}
	return raw
}

func errorsAs(err error, target **XaiopByteError) bool {
	if err == nil {
		return false
	}
	be, ok := err.(*XaiopByteError)
	if ok {
		*target = be
		return true
	}
	return false
}

func TestSinkAppendReplaceClone(t *testing.T) {
	var texts []string
	var commits []any
	var clones []any
	saw := false
	sink := NewXaiopSink(byteModeAddressable, false, false)
	sink.On([]any{"article", "body", "text"}, sinkAppend, func(text string, _ map[string]any) {
		texts = append(texts, text)
	}, nil)
	sink.On([]any{"n"}, sinkReplace, func(string, map[string]any) { saw = true }, func(value any, _ map[string]any) {
		commits = append(commits, value)
	})
	sink.On([]any{"n"}, sinkClone, nil, func(value any, _ map[string]any) {
		clones = append(clones, value)
	})
	if _, err := sink.PushString(">\n>article\n>body\ntext:hel"); err != nil {
		t.Fatal(err)
	}
	if _, err := sink.PushString("lo\n<\n<\nn:1"); err != nil {
		t.Fatal(err)
	}
	if _, err := sink.PushString("2\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := sink.Finish(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(texts, []string{"hel", "lo"}) {
		t.Fatalf("texts %#v", texts)
	}
	if saw {
		t.Fatal("replace saw text")
	}
	if !reflect.DeepEqual(commits, []any{int64(12)}) || !reflect.DeepEqual(clones, []any{int64(12)}) {
		t.Fatalf("commits %#v clones %#v", commits, clones)
	}
	got, err := sink.Value()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{
		"article": map[string]any{"body": map[string]any{"text": "hello"}},
		"n":       int64(12),
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("tree %#v", got)
	}
}

func TestSinkPathsExactAndWalkHasNoTree(t *testing.T) {
	var texts []string
	var nested []string
	sink := NewXaiopSink(byteModeAddressable, false, false)
	sink.On([]any{"obj"}, sinkAppend, func(text string, _ map[string]any) {
		texts = append(texts, text)
	}, nil)
	sink.On([]any{"obj", "k"}, sinkAppend, func(text string, _ map[string]any) {
		nested = append(nested, text)
	}, nil)
	if _, err := sink.PushString(">\n>obj\nk:hello\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := sink.Finish(); err != nil {
		t.Fatal(err)
	}
	if len(texts) != 0 || !reflect.DeepEqual(nested, []string{"hello"}) {
		t.Fatalf("texts %#v nested %#v", texts, nested)
	}
	walk := NewXaiopByteParser(byteModeWalk, false, false)
	if _, err := walk.PushString("k:1\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := walk.Finish(); err != nil {
		t.Fatal(err)
	}
	if _, err := walk.Value(); err == nil || err.(*XaiopByteError).Code != "no-tree" {
		t.Fatalf("value %v", err)
	}
	if _, err := walk.PushString("a"); err == nil || err.(*XaiopByteError).Code != "closed" {
		t.Fatalf("push %v", err)
	}
}

func TestSinkCancelRecoverAndOnEvent(t *testing.T) {
	var k []string
	var other []string
	var types []string
	replaceSawText := false
	replaceCancelled := false
	dropped := NewXaiopSinkRecover(byteModeAddressable, false, false, "structure")
	dropped.OnEvent(func(ev map[string]any) { types = append(types, ev["type"].(string)) })
	dropped.OnHooks([]any{"k"}, sinkAppend,
		func(text string, _ map[string]any) { k = append(k, "text:"+text) },
		nil,
		func(map[string]any) { k = append(k, "cancel") },
		func(ev map[string]any) { k = append(k, "recover:"+ev["action"].(string)) },
	)
	dropped.OnHooks([]any{"m"}, sinkAppend,
		func(text string, _ map[string]any) { other = append(other, text) },
		nil,
		func(map[string]any) { other = append(other, "cancel") },
		func(map[string]any) { other = append(other, "recover") },
	)
	dropped.OnHooks([]any{"k"}, sinkReplace,
		func(string, map[string]any) { replaceSawText = true },
		nil,
		func(map[string]any) { replaceCancelled = true },
		nil,
	)
	if _, err := dropped.PushString(">\nk:ab\\q\nm:2\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := dropped.Finish(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(k, []string{"text:abq", "cancel", "recover:drop"}) {
		t.Fatalf("k %#v", k)
	}
	if !reflect.DeepEqual(other, []string{"2"}) || replaceSawText || !replaceCancelled {
		t.Fatalf("other %#v text %v cancel %v", other, replaceSawText, replaceCancelled)
	}
	joined := strings.Join(types, ",")
	if !strings.Contains(joined, "structure") || !strings.Contains(joined, "content-cancel") || !strings.Contains(joined, "recover") {
		t.Fatalf("types %#v", types)
	}

	var rewritten []string
	guessed := NewXaiopSinkRecover(byteModeAddressable, false, false, "guess")
	guessed.OnHooks([]any{"k"}, sinkAppend,
		func(text string, _ map[string]any) { rewritten = append(rewritten, "text:"+text) },
		nil,
		func(map[string]any) { rewritten = append(rewritten, "cancel") },
		func(ev map[string]any) { rewritten = append(rewritten, "recover:"+ev["action"].(string)) },
	)
	if _, err := guessed.PushString("k:ab\\q\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := guessed.Finish(); err != nil {
		t.Fatal(err)
	}
	if !reflect.DeepEqual(rewritten, []string{"text:abq", "cancel", "recover:rewrite", "text:abq"}) {
		t.Fatalf("rewritten %#v", rewritten)
	}
}

func TestAcceptanceLocksRecoveryTreesAndSinkEdges(t *testing.T) {
	samples := []struct {
		recover string
		wire    string
		tree    any
	}{
		{"structure", ">\nk:ab\\q\nm:2\n", map[string]any{"m": int64(2)}},
		{"structure", ">\n>article\n>bo dy\n>x\nk:1\n<\n<\ntitle:ok\n", map[string]any{"article": map[string]any{"title": "ok"}}},
		{"structure", ">\n>article\n>bo dy\nk:1\n.\ntitle:ok\n", map[string]any{"article": map[string]any{}, "title": "ok"}},
		{"structure", "=nope\nk:1\n", map[string]any{"$fragment": map[string]any{"k": int64(1)}}},
		{"structure", "text:ab\\", map[string]any{}},
		{"guess", ">>item\nk:1\n", map[string]any{"$fragment": map[string]any{"item": map[string]any{"k": int64(1)}}}},
		{"guess", ">\n:12\n", map[string]any{"_": []any{int64(12)}}},
		{"guess", "=meta\nname:a\n", map[string]any{"$fragment": map[string]any{"meta": map[string]any{"name": "a"}}}},
		{"guess", "k:ab\\q\n", map[string]any{"$fragment": map[string]any{"k": "abq"}}},
		{"guess", ">\nk:1\n", map[string]any{"k": int64(1)}},
		{"guess", ">\n>box-\n>item\nk:1\n", map[string]any{"box": []any{}, "item": map[string]any{"k": int64(1)}}},
		{"guess", "a:1\n>\nb:2\n", map[string]any{"$fragment": map[string]any{"a": int64(1), "b": int64(2)}}},
		{"guess", ">\n&\nk:1\n", map[string]any{"k": int64(1)}},
		{"guess", "-\n?2\n", []any{map[string]any{}, map[string]any{}, map[string]any{}}},
	}
	for _, sample := range samples {
		parser := NewXaiopByteParserRecover(byteModeAddressable, false, false, sample.recover)
		if _, err := parser.PushString(sample.wire); err != nil {
			t.Fatalf("%s push: %v", sample.wire, err)
		}
		if _, err := parser.Finish(); err != nil {
			t.Fatalf("%s finish: %v", sample.wire, err)
		}
		val, err := parser.Value()
		if err != nil {
			t.Fatal(err)
		}
		if canon(val) != canon(sample.tree) {
			t.Fatalf("%s\n got %s\nwant %s", sample.wire, canon(val), canon(sample.tree))
		}
	}

	strict := NewXaiopByteParser(byteModeAddressable, false, false)
	if _, err := strict.PushString("k:ab\\q\n"); err == nil || err.(*XaiopByteError).Code != "syntax" {
		t.Fatalf("strict %v", err)
	}
	walk := NewXaiopByteParserRecover(byteModeWalk, false, false, "guess")
	if _, err := walk.PushString("k:1\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := walk.Finish(); err != nil {
		t.Fatal(err)
	}
	if _, err := walk.Value(); err == nil || err.(*XaiopByteError).Code != "no-tree" {
		t.Fatalf("walk %v", err)
	}

	wire := ">\nk:ab\\q\nm:2\n"
	direct := NewXaiopByteParserRecover(byteModeAddressable, false, false, "structure")
	direct.RetainEvents()
	if _, err := direct.PushString(wire); err != nil {
		t.Fatal(err)
	}
	if _, err := direct.Finish(); err != nil {
		t.Fatal(err)
	}
	var seen []string
	sink := NewXaiopSinkRecover(byteModeAddressable, false, false, "structure")
	sink.OnEvent(func(ev map[string]any) { seen = append(seen, ev["type"].(string)) })
	sink.OnHooks([]any{"k", "x"}, sinkAppend, nil, nil,
		func(map[string]any) { t.Fatal("prefix path must not cancel") },
		func(map[string]any) { t.Fatal("prefix path must not recover") },
	)
	if _, err := sink.PushString(wire); err != nil {
		t.Fatal(err)
	}
	if _, err := sink.Finish(); err != nil {
		t.Fatal(err)
	}
	var directTypes []string
	for _, ev := range direct.Events() {
		directTypes = append(directTypes, ev["type"].(string))
	}
	if !reflect.DeepEqual(seen, directTypes) {
		t.Fatalf("events %#v\n sink %#v", directTypes, seen)
	}

	recovered := false
	skip := NewXaiopSinkRecover(byteModeAddressable, false, false, "structure")
	skip.OnHooks([]any{"article"}, sinkAppend, nil, nil, nil, func(map[string]any) { recovered = true })
	if _, err := skip.PushString(">\n>article\n>bo dy\nk:1\n<\ntitle:ok\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := skip.Finish(); err != nil {
		t.Fatal(err)
	}
	if recovered {
		t.Fatal("skip notified a path that was not cancelled")
	}
	got, err := skip.Value()
	if err != nil {
		t.Fatal(err)
	}
	if canon(got) != canon(map[string]any{"article": map[string]any{"title": "ok"}}) {
		t.Fatalf("skip tree %s", canon(got))
	}
}

func TestFailedParserStaysClosed(t *testing.T) {
	parser := NewXaiopByteParser(byteModeWalk, false, false)
	_, err := parser.PushString("=")
	be, ok := err.(*XaiopByteError)
	if !ok || be.Code != "address-operator" {
		t.Fatalf("%v", err)
	}
	_, err = parser.PushString("a")
	be, ok = err.(*XaiopByteError)
	if !ok || be.Code != "closed" {
		t.Fatalf("%v", err)
	}
}
