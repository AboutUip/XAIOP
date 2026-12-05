package ws_test

import (
	"testing"

	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/ws"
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

func TestResumeStateKeepsOutboundSeqBesideSeatCursor(t *testing.T) {
	client, _ := ws.NewMockPair()
	conn, err := ws.NewConnection(client, &ws.ConnectionOptions{Session: true})
	if err != nil {
		t.Fatal(err)
	}
	if conn.ResumeState() != nil || conn.ResumeStateAt([]string{"a"}) != nil {
		t.Fatal("no control-host resume cursor without a seat session")
	}
	if err := conn.PushJSON("a", 1, true); err != nil {
		t.Fatal(err)
	}
	conn.SetSeatsSession(fakeSeats{
		spine: map[string]any{
			"sessionId": "seat-s", "parent": nil, "path": []string{}, "logSeq": 4, "epoch": 2,
		},
		slices: map[string]map[string]any{
			"a": {"sessionId": "seat-s", "path": []string{"a"}, "logSeq": 9, "epoch": 2},
		},
	})
	spine := conn.ResumeState()
	if spine["logSeq"] != 4 || spine["seq"] != 0 || spine["outboundSeq"] != 1 || spine["inboundSeq"] != 0 || spine["sessionId"] != "seat-s" {
		t.Fatal(spine)
	}
	child := conn.ResumeStateAt([]string{"a"})
	if child["logSeq"] != 9 || child["seq"] != 0 || child["outboundSeq"] != 1 {
		t.Fatal(child)
	}
	path, _ := child["path"].([]string)
	if len(path) != 1 || path[0] != "a" {
		t.Fatal(child)
	}
}
