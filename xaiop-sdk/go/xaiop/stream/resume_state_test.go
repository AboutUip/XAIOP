package stream_test

import (
	"testing"

	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/stream"
)

type fakeSeats struct {
	spine  map[string]any
	slices map[string]map[string]any
}

func (f fakeSeats) ResumeState() map[string]any { return f.spine }

func (f fakeSeats) ResumeStateAt(path []string) map[string]any {
	if len(path) == 0 {
		return f.spine
	}
	if f.slices == nil {
		return nil
	}
	return f.slices[path[0]]
}

func TestResumeStateIgnoresPathUntilSeatsAttached(t *testing.T) {
	s, err := stream.NewXaiopStream("raw://seats", stream.Options{})
	if err != nil {
		t.Fatal(err)
	}
	if s.ResumeState() != nil || s.ResumeStateAt([]string{"a"}) != nil {
		t.Fatal("go stream has no control-host resume cursor")
	}
	seats := fakeSeats{
		spine: map[string]any{
			"sessionId": "seat-s", "parent": nil, "path": []string{}, "logSeq": 4, "epoch": 2,
		},
		slices: map[string]map[string]any{
			"a": {"sessionId": "seat-s", "parent": []string{"p"}, "path": []string{"a"}, "logSeq": 9, "epoch": 2},
		},
	}
	s.SetSeatsSession(seats)
	spine := s.ResumeState()
	if spine["sessionId"] != "seat-s" || spine["logSeq"] != 4 || spine["seq"] != 0 || spine["inboundSeq"] != 0 || spine["epoch"] != 2 {
		t.Fatal(spine)
	}
	path, _ := spine["path"].([]string)
	if len(path) != 0 {
		t.Fatal(spine)
	}
	child := s.ResumeStateAt([]string{"a"})
	got, _ := child["path"].([]string)
	if child["logSeq"] != 9 || child["seq"] != 0 || child["inboundSeq"] != 0 || len(got) != 1 || got[0] != "a" {
		t.Fatal(child)
	}
	if s.ResumeStateAt([]string{"missing"}) != nil {
		t.Fatal("missing slice")
	}
	s.SetSeatsSession(nil)
	if s.ResumeState() != nil {
		t.Fatal("detach")
	}
}
