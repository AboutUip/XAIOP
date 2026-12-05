package stream

import (
	"testing"

	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop"
)

func TestStreamDecideSeesSplitContent(t *testing.T) {
	mergeFalse := false
	s, err := NewXaiopStream("raw://decide", Options{
		MergeChunkWindow: &mergeFalse,
		Decide: []func(map[string]any) any{
			func(ctx map[string]any) any {
				if ctx["when"] == "text" && ctx["text"] == "hel" {
					return "HEL"
				}
				return nil
			},
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	if err := s.SendRaw(ChunksOf(">\nk:hel", "lo\n.\n")); err != nil {
		t.Fatal(err)
	}
	got := s.Snapshot()
	want, err := xaiop.Parse(">\nk:HELlo\n.\n")
	if err != nil {
		t.Fatal(err)
	}
	want = xaiop.Materialize(want)
	if !reflectDeepDecide(got, want) {
		t.Fatalf("snapshot=%#v want=%#v", got, want)
	}
}

func reflectDeepDecide(a, b any) bool {
	am, aok := a.(map[string]any)
	bm, bok := b.(map[string]any)
	if !aok || !bok || len(am) != len(bm) {
		return false
	}
	for k, av := range am {
		if av != bm[k] {
			return false
		}
	}
	return true
}
