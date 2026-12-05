package xaiop

import (
	"encoding/json"
	"strings"
	"testing"
	"time"
)

func TestDecideTextRewritesValue(t *testing.T) {
	p := NewXaiopByteParser(byteModeAddressable, false, false)
	p.OnDecide(func(ctx map[string]any) any {
		if ctx["when"] == "text" && ctx["text"] == "hel" {
			return "HEL"
		}
		return nil
	})
	if _, err := p.PushString(">\nk:hel"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.PushString("lo\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	got, err := p.Value()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"k": "HELlo"}
	if !reflectDeep(got, want) {
		t.Fatalf("value = %#v, want %#v", got, want)
	}
}

func TestDecideLineDrops(t *testing.T) {
	p := NewXaiopByteParser(byteModeAddressable, false, false)
	p.OnDecide(func(ctx map[string]any) any {
		if ctx["when"] != "line" {
			return nil
		}
		raw, _ := ctx["raw"].(string)
		if len(raw) >= 2 && raw[:2] == "b:" {
			return DecideDrop
		}
		if raw == "a:1" {
			return "a:7"
		}
		return nil
	})
	if _, err := p.PushString(">\na:1\nb:2\nc:3\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	got, err := p.Value()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"a": int64(7), "c": int64(3)}
	if !reflectDeep(got, want) && !reflectDeep(got, map[string]any{"a": 7, "c": 3}) {
		t.Fatalf("value = %#v", got)
	}
}

func TestDecideErrorKeepsParserOpen(t *testing.T) {
	p := NewXaiopByteParser(byteModeAddressable, false, false)
	p.OnDecide(func(ctx map[string]any) any {
		if ctx["when"] == "error" {
			return DecideDrop
		}
		return nil
	})
	if _, err := p.PushString(">\nk:ab\\q\nk:2\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	got, err := p.Value()
	if err != nil {
		t.Fatal(err)
	}
	if !reflectDeep(got, map[string]any{"k": int64(2)}) && !reflectDeep(got, map[string]any{"k": 2}) {
		t.Fatalf("value = %#v", got)
	}
}

func reflectDeep(a, b any) bool {
	ab, err1 := jsonMarshal(a)
	bb, err2 := jsonMarshal(b)
	return err1 == nil && err2 == nil && string(ab) == string(bb)
}

func jsonMarshal(v any) ([]byte, error) {
	return json.Marshal(v)
}

func TestDecideChainAndDrop(t *testing.T) {
	p := NewXaiopByteParser(byteModeAddressable, false, false)
	p.OnDecide(func(ctx map[string]any) any {
		if ctx["when"] != "text" {
			return nil
		}
		if ctx["text"] == "ab" {
			return "AB"
		}
		return nil
	})
	p.OnDecide(func(ctx map[string]any) any {
		if ctx["when"] == "text" && ctx["text"] == "AB" {
			return DecideDrop
		}
		return nil
	})
	if _, err := p.PushString(">\nk:ab\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	got, err := p.Value()
	if err != nil {
		t.Fatal(err)
	}
	if !reflectDeep(got, map[string]any{"k": ""}) {
		t.Fatalf("value = %#v", got)
	}
}

func TestDecideSplitErrorAndNewline(t *testing.T) {
	p := NewXaiopByteParser(byteModeAddressable, false, false)
	p.OnDecide(func(ctx map[string]any) any {
		if ctx["when"] == "error" {
			return DecideDrop
		}
		return nil
	})
	if _, err := p.PushString(">\nk:ab\\q"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.PushString("XX\nk:3\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	got, err := p.Value()
	if err != nil {
		t.Fatal(err)
	}
	if !reflectDeep(got, map[string]any{"k": int64(3)}) && !reflectDeep(got, map[string]any{"k": 3}) {
		t.Fatalf("value = %#v", got)
	}

	lines := NewXaiopByteParser(byteModeAddressable, false, false)
	lines.OnDecide(func(ctx map[string]any) any {
		if ctx["when"] == "text" && ctx["text"] == "a" {
			return "b\nc"
		}
		return nil
	})
	if _, err := lines.PushString(">\nk:a\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := lines.Finish(); err != nil {
		t.Fatal(err)
	}
	got, err = lines.Value()
	if err != nil {
		t.Fatal(err)
	}
	if !reflectDeep(got, map[string]any{"k": "b\nc"}) {
		t.Fatalf("newline value = %#v", got)
	}
}

func TestEventLogDropsUnlessRetained(t *testing.T) {
	p := NewXaiopByteParser(byteModeAddressable, false, false)
	batch, err := p.PushString(">\nk:1\n")
	if err != nil {
		t.Fatal(err)
	}
	if len(p.Events()) != 0 {
		t.Fatalf("log kept %d events", len(p.Events()))
	}
	found := false
	for _, ev := range batch {
		if ev["type"] == "content-commit" {
			found = true
		}
	}
	if !found {
		t.Fatal("batch missing content-commit")
	}
	p.RetainEvents()
	if _, err := p.PushString("m:2\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	found = false
	for _, ev := range p.Events() {
		if ev["type"] == "content-commit" {
			found = true
		}
	}
	if !found {
		t.Fatal("retained log missing content-commit")
	}
	got, err := p.Value()
	if err != nil {
		t.Fatal(err)
	}
	if !reflectDeep(got, map[string]any{"k": int64(1), "m": int64(2)}) {
		t.Fatalf("value = %#v", got)
	}
}

func TestWatchedPathSkipsSiblingSubtree(t *testing.T) {
	sink := NewXaiopSink(byteModeAddressable, false, false)
	var texts []string
	sink.On([]any{"keep", "v"}, sinkAppend, func(text string, _ map[string]any) {
		texts = append(texts, text)
	}, nil)
	batch, err := sink.PushString(">\n>keep\nv:1\n>skip\nv:9\n<\nv:2\n")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := sink.Finish(); err != nil {
		t.Fatal(err)
	}
	if !reflectDeep(texts, []string{"1", "2"}) {
		t.Fatalf("texts = %#v", texts)
	}
	for _, ev := range batch {
		if ev["text"] == "9" {
			t.Fatal("unwatched text was delivered")
		}
	}
	got, err := sink.Value()
	if err != nil {
		t.Fatal(err)
	}
	want := map[string]any{"keep": map[string]any{"v": int64(2)}}
	if !reflectDeep(got, want) {
		t.Fatalf("value = %#v", got)
	}
}

func TestEscapedScanStaysLinear(t *testing.T) {
	once := func(n int) time.Duration {
		p := NewXaiopByteParser(byteModeWalk, false, false)
		body := strings.Repeat(`\`, n)
		t0 := time.Now()
		if _, err := p.PushString("k:" + body + "\n"); err != nil {
			t.Fatal(err)
		}
		if _, err := p.Finish(); err != nil {
			t.Fatal(err)
		}
		return time.Since(t0)
	}
	once(4000)
	small := once(64000)
	large := once(256000)
	if large > small*6 {
		t.Fatalf("256k %s vs 64k %s", large, small)
	}
	if large > time.Second {
		t.Fatalf("256k took %s", large)
	}
}
