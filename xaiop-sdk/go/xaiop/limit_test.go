package xaiop

import "testing"

func TestLimitNoLimitNeverNotifies(t *testing.T) {
	calls := 0
	p := NewXaiopByteParser(byteModeAddressable, false, false)
	p.OnLimit(func(map[string]any) { calls++ })
	if _, err := p.PushString(">\nk:abcd\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	if calls != 0 {
		t.Fatalf("calls %d", calls)
	}
}

func TestLimitLineCrossesOncePerLine(t *testing.T) {
	var seen []map[string]any
	p := NewXaiopByteParser(byteModeAddressable, false, false)
	p.LineLimit(4)
	p.OnLimit(func(notice map[string]any) { seen = append(seen, notice) })
	if _, err := p.PushString(">\nk:abc"); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 0 {
		t.Fatalf("early %#v", seen)
	}
	if _, err := p.PushString("d\n"); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 1 || seen[0]["kind"] != "line" || seen[0]["length"] != 4 {
		t.Fatalf("seen %#v", seen)
	}
	if _, err := p.PushString("m:abcd\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 2 {
		t.Fatalf("seen %d", len(seen))
	}
	got, err := p.Value()
	if err != nil {
		t.Fatal(err)
	}
	if !reflectDeep(got, map[string]any{"k": "abcd", "m": "abcd"}) {
		t.Fatalf("value %#v", got)
	}
}

func TestLimitTreeCountsFedCharacters(t *testing.T) {
	var seen []string
	p := NewXaiopByteParser(byteModeAddressable, false, false)
	p.TreeLimit(4)
	p.OnLimit(func(notice map[string]any) {
		seen = append(seen, notice["kind"].(string)+":"+itoaLimit(notice["length"]))
	})
	if _, err := p.PushString(">\nk:ab\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	if len(seen) != 1 || seen[0] != "tree:4" {
		t.Fatalf("seen %#v", seen)
	}
	walk := 0
	w := NewXaiopByteParser(byteModeWalk, false, false)
	w.TreeLimit(1)
	w.OnLimit(func(map[string]any) { walk++ })
	if _, err := w.PushString(">\nk:abcd\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := w.Finish(); err != nil {
		t.Fatal(err)
	}
	if walk != 0 {
		t.Fatalf("walk %d", walk)
	}
}

func TestLimitSmallerOverwriteRearms(t *testing.T) {
	calls := 0
	p := NewXaiopByteParser(byteModeAddressable, false, false)
	p.TreeLimit(5)
	p.OnLimit(func(map[string]any) { calls++ })
	if _, err := p.PushString(">\nk:abcd\n"); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("calls %d", calls)
	}
	if _, err := p.PushString("k:a\n"); err != nil {
		t.Fatal(err)
	}
	if calls != 1 {
		t.Fatalf("calls %d", calls)
	}
	if _, err := p.PushString("k:abcd\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	if calls != 2 {
		t.Fatalf("calls %d", calls)
	}
}

func TestLimitOmittedSiblingDoesNotAdd(t *testing.T) {
	calls := 0
	p := NewXaiopByteParser(byteModeAddressable, false, false)
	p.TreeLimit(11)
	p.Watch([]any{"keep"})
	p.OnLimit(func(map[string]any) { calls++ })
	if _, err := p.PushString(">\n>keep\nv:aa\n<\n>skip\nv:bbbbbbbb\n<\n.\n"); err != nil {
		t.Fatal(err)
	}
	if _, err := p.Finish(); err != nil {
		t.Fatal(err)
	}
	if calls != 0 {
		t.Fatalf("calls %d", calls)
	}
}

func itoaLimit(v any) string {
	switch n := v.(type) {
	case int:
		return itoaSmall(n)
	default:
		return ""
	}
}

func itoaSmall(n int) string {
	if n == 0 {
		return "0"
	}
	var b [16]byte
	i := len(b)
	neg := n < 0
	if neg {
		n = -n
	}
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	if neg {
		i--
		b[i] = '-'
	}
	return string(b[i:])
}
