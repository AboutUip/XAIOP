package seat

import (
	"encoding/json"
	"strings"
	"testing"

	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop"
	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/control"
	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/stream"
)

func harness(t *testing.T) (*Session, *[]string) {
	t.Helper()
	errors := []string{}
	s := NewSession(Options{Seats: true, SessionID: "sess", OnSeatError: func(err *Error) {
		errors = append(errors, err.Code)
	}})
	frame, err := s.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Ingest(frame); err != nil {
		t.Fatal(err)
	}
	return s, &errors
}

func hello(s *Session, id string, path []string, extra map[string]any) string {
	body := map[string]any{
		"op": "hello", "sessionId": s.SessionID(), "id": id, "path": path,
		"parent": nil, "role": "producer", "epoch": 0, "endpointToken": "tok-" + id,
	}
	for k, v := range extra {
		body[k] = v
	}
	frame, err := control.EncodeSliceFrame(body)
	if err != nil {
		panic(err)
	}
	return frame
}

func seq(s *Session, id string, n int) string {
	frame, err := control.EncodeSliceFrame(map[string]any{
		"op": "seq", "sessionId": s.SessionID(), "id": id, "seq": n,
	})
	if err != nil {
		panic(err)
	}
	return frame
}

func jsonEqual(t *testing.T, got, want any) {
	t.Helper()
	a, _ := json.Marshal(got)
	b, _ := json.Marshal(want)
	if string(a) != string(b) {
		t.Fatalf("json %s != %s", a, b)
	}
}

func TestClassicOmitsSlice(t *testing.T) {
	s := NewSession(Options{})
	for _, cap := range s.Capabilities() {
		if cap == Capability {
			t.Fatal("classic session advertised slice")
		}
	}
}

func TestSpinePhaseSteady(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\nk:ab\n.\n")
	if s.Spine().State() != "steady" || s.Spine().LogSeq() != 1 {
		t.Fatalf("spine %s %d", s.Spine().State(), s.Spine().LogSeq())
	}
	jsonEqual(t, s.Spine().Value(), map[string]any{"k": "ab"})
}

func TestSeqGap(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 3))
	_ = s.Ingest(">\nk:ab\n.\n")
	if !strings.Contains(strings.Join(*errors, ","), "SLICE_SEQ_GAP") || s.Spine().LogSeq() != 0 {
		t.Fatalf("errors %v log %d", *errors, s.Spine().LogSeq())
	}
}

func TestHelloConflict(t *testing.T) {
	s, errors := harness(t)
	frame := hello(s, "a", []string{"p1"}, nil)
	_ = s.Ingest(frame)
	_ = s.Ingest(frame)
	_ = s.Ingest(hello(s, "a", []string{"p2"}, nil))
	if !strings.Contains(strings.Join(*errors, ","), "SLICE_HELLO_CONFLICT") {
		t.Fatal(*errors)
	}
	if got := s.Seat([]string{"p1"}).Path(); len(got) != 1 || got[0] != "p1" {
		t.Fatal(got)
	}
	if s.Seat([]string{"p2"}) != nil {
		t.Fatal("p2 bound")
	}
}

func TestPrefixRejected(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(hello(s, "b", []string{"a", "b"}, nil))
	if !strings.Contains(strings.Join(*errors, ","), "SEAT_PATH_CONFLICT") {
		t.Fatal(*errors)
	}
}

func TestJoinLatches(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(hello(s, "a", []string{"p1"}, nil))
	_ = s.Ingest(hello(s, "b", []string{"p2"}, nil))
	job, err := s.Join(map[string]any{"paths": [][]string{{"p1"}, {"p2"}}, "logSeq": 1})
	if err != nil || job.Status() != "pending" {
		t.Fatal(err, job)
	}
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1\n.\n")
	if job.Status() != "pending" {
		t.Fatal(job.Status())
	}
	_ = s.Ingest(seq(s, "b", 1))
	_ = s.Ingest(">\nm:2\n.\n")
	if job.Status() != "satisfied" || len(job.Result()) != 2 {
		t.Fatalf("%s %v", job.Status(), job.Result())
	}
	_ = s.Ingest(seq(s, "a", 2))
	_ = s.Ingest(">\nk:9\n.\n")
	jsonEqual(t, job.Result()[0]["value"], map[string]any{"k": 1})
}

func TestJoinCutZero(t *testing.T) {
	s := NewSession(Options{Seats: true})
	_, err := s.Join(map[string]any{"paths": [][]string{{"a"}}, "logSeq": 0})
	se, ok := err.(*Error)
	if !ok || se.Code != "JOIN_CUT_INVALID" {
		t.Fatal(err)
	}
}

func TestSliceBeforeSession(t *testing.T) {
	errors := []string{}
	s := NewSession(Options{Seats: true, OnSeatError: func(err *Error) { errors = append(errors, err.Code) }})
	_ = s.Ingest(hello(s, "a", []string{"p1"}, nil))
	if !strings.Contains(strings.Join(errors, ","), "SLICE_NO_SESSION") {
		t.Fatal(errors)
	}
}

func TestUnknownOp(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"p1"}, nil))
	frame, _ := control.EncodeSliceFrame(map[string]any{"op": "nope", "sessionId": s.SessionID(), "id": "a"})
	_ = s.Ingest(frame)
	if !strings.Contains(strings.Join(*errors, ","), "SLICE_UNKNOWN_OP") || s.Seat([]string{"p1"}).State() != "partial" {
		t.Fatal(*errors, s.Seat([]string{"p1"}))
	}
}

func TestDuplexChildRejected(t *testing.T) {
	s := NewSession(Options{Seats: true})
	_, err := s.OpenSlice(map[string]any{"path": []string{"a"}, "role": "duplex"})
	se, ok := err.(*Error)
	if !ok || se.Code != "SLICE_ROLE_INVALID" {
		t.Fatal(err)
	}
}

func TestQuantumYield(t *testing.T) {
	q := 2
	s := NewSession(Options{Seats: true, Mode: "cross", QuantumLines: &q})
	peerFrame, err := s.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(peerFrame)
	a, err := s.OpenSlice(map[string]any{"path": []string{"a"}, "id": "a", "role": "producer", "quantumLines": 2})
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.OpenSlice(map[string]any{"path": []string{"b"}, "id": "b", "role": "producer", "quantumLines": 2})
	if err != nil {
		t.Fatal(err)
	}
	_ = a.Write("k:1\nk:2\nk:3\n.\n")
	_ = b.Write("m:1\nm:2\nm:3\n.\n")
	wire := s.TakeOutbound()
	if strings.Count(wire, "yield") < 1 || !strings.Contains(wire, `"id":"a"`) && !strings.Contains(wire, `"id": "a"`) {
		t.Fatal(wire)
	}
	if !strings.Contains(wire, `"id":"b"`) && !strings.Contains(wire, `"id": "b"`) {
		t.Fatal(wire)
	}
}

func TestSoloNoYield(t *testing.T) {
	q := 1
	s := NewSession(Options{Seats: true, Mode: "cross", QuantumLines: &q})
	frame, err := s.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(frame)
	a, _ := s.OpenSlice(map[string]any{"path": []string{"a"}, "id": "a", "role": "producer"})
	_ = a.Write("k:1\nk:2\n.\n")
	if strings.Contains(s.TakeOutbound(), "yield") {
		t.Fatal("solo yielded")
	}
}

func TestHashNotJSONKey(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n#p1\nk:aa\n.\n")
	raw, _ := json.Marshal(s.Value())
	if strings.Contains(string(raw), `"p1"`) || s.Spine().Value() == nil {
		t.Fatal(string(raw))
	}
}

func TestLimitIgnored(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	seen := 0
	s.Spine().TreeLimit(1)
	s.Spine().OnLimit(func(map[string]any) { seen++ })
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\nk:abcd\n.\n")
	if seen < 1 || s.Spine().State() != "steady" {
		t.Fatalf("seen %d state %s", seen, s.Spine().State())
	}
}

func TestAbortSibling(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(hello(s, "b", []string{"b"}, nil))
	_ = s.Ingest(seq(s, "b", 1))
	_ = s.Ingest(">\nm:2\n.\n")
	frame, _ := control.EncodeSliceFrame(map[string]any{
		"op": "abort", "sessionId": s.SessionID(), "id": "a", "code": "stop",
	})
	_ = s.Ingest(frame)
	if s.Seat([]string{"a"}).State() != "absent" || s.Seat([]string{"b"}).LogSeq() != 1 {
		t.Fatal(s.Seat([]string{"a"}).State(), s.Seat([]string{"b"}).LogSeq())
	}
	jsonEqual(t, s.Seat([]string{"b"}).Value(), map[string]any{"m": 2})
}

func TestResumeFuture(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	frame, _ := control.EncodeSliceFrame(map[string]any{
		"op": "resume", "sessionId": s.SessionID(), "id": "a", "fromSeq": 4,
		"epoch": 0, "path": []string{"a"}, "parent": nil,
	})
	_ = s.Ingest(frame)
	if !strings.Contains(strings.Join(*errors, ","), "SLICE_RESUME_FUTURE") || s.Seat([]string{"a"}).State() != "partial" {
		t.Fatal(*errors)
	}
}

func TestYieldInsideOneChunk(t *testing.T) {
	q := 2
	s := NewSession(Options{Seats: true, Mode: "cross", QuantumLines: &q})
	peerFrame, err := s.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(peerFrame)
	a, err := s.OpenSlice(map[string]any{"path": []string{"a"}, "id": "a", "role": "producer", "quantumLines": 2})
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.OpenSlice(map[string]any{"path": []string{"b"}, "id": "b", "role": "producer", "quantumLines": 2})
	if err != nil {
		t.Fatal(err)
	}
	_ = a.Write(">\nk:1\nk:2\nk:3\n.\n")
	_ = b.Write(">\nm:1\nm:2\nm:3\n.\n")
	wire := s.TakeOutbound()
	if !strings.Contains(wire, `"op":"open"`) {
		t.Fatal(wire)
	}
	receiver, _ := harness(t)
	_ = receiver.Ingest(hello(receiver, "a", []string{"a"}, nil))
	_ = receiver.Ingest(hello(receiver, "b", []string{"b"}, nil))
	_ = receiver.Ingest(wire)
	if receiver.Seat([]string{"a"}).LogSeq() != 1 || receiver.Seat([]string{"b"}).LogSeq() != 1 {
		t.Fatalf("log %d %d", receiver.Seat([]string{"a"}).LogSeq(), receiver.Seat([]string{"b"}).LogSeq())
	}
	jsonEqual(t, receiver.Seat([]string{"a"}).Value(), map[string]any{"k": 3})
}

func TestSeatsOffOmitsSliceFrames(t *testing.T) {
	s := NewSession(Options{})
	if err := s.Spine().Write("k:1\n.\n"); err != nil {
		t.Fatal(err)
	}
	wire := s.TakeOutbound()
	if strings.Contains(wire, "#!") || !strings.Contains(wire, "k:1") {
		t.Fatal(wire)
	}
}

func TestDecideDropsALineBeforeDemux(t *testing.T) {
	lines := 0
	s := NewSession(Options{
		Seats: true, SessionID: "sess",
		OnDecide: func(ctx map[string]any) any {
			if ctx["when"] != "line" {
				return nil
			}
			lines++
			if ctx["raw"] == "skip:1" {
				return xaiop.DecideDrop
			}
			return nil
		},
	})
	frame, err := s.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(frame)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\nk:ab\nskip:1\n.\n")
	if s.Spine().LogSeq() != 1 {
		t.Fatal(s.Spine().LogSeq(), s.Spine().Value())
	}
	jsonEqual(t, s.Spine().Value(), map[string]any{"k": "ab"})
	if lines < 4 {
		t.Fatal(lines)
	}
}

func TestSpineAtIntoAttachedSeat(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n>a\n<\nkeep:1\n.\n")
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nm:2\n.\n")
	_ = s.Ingest(seq(s, "spine", 2))
	_ = s.Ingest(">\n@a\nz:9\nkeep:2\n.\n")
	if !strings.Contains(strings.Join(*errors, ","), "SEAT_SPINE_INTRUSION") {
		t.Fatal(*errors)
	}
	jsonEqual(t, s.Seat([]string{"a"}).Value(), map[string]any{"m": 2})
	raw, _ := json.Marshal(s.Spine().Value())
	if !strings.Contains(string(raw), `"keep":2`) || !strings.Contains(string(raw), `"z":9`) {
		t.Fatal(string(raw))
	}
}

func TestFrameSplitAbortsOnlyThatSeat(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(hello(s, "b", []string{"b"}, nil))
	_ = s.Ingest(seq(s, "b", 1))
	_ = s.Ingest(">\nm:2\n.\n")
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1")
	frame, err := control.EncodeSliceFrame(map[string]any{"op": "yield", "sessionId": s.SessionID(), "id": "a"})
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(frame)
	if !strings.Contains(strings.Join(*errors, ","), "SLICE_FRAME_SPLIT") {
		t.Fatal(*errors)
	}
	if s.Seat([]string{"a"}).State() != "absent" || s.Seat([]string{"b"}).LogSeq() != 1 {
		t.Fatalf("a %s b %d", s.Seat([]string{"a"}).State(), s.Seat([]string{"b"}).LogSeq())
	}
	jsonEqual(t, s.Seat([]string{"b"}).Value(), map[string]any{"m": 2})
}

func TestResumeStateIsSpineUnlessNamed(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\nk:1\n.\n")
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nm:2\n.\n")
	if s.ResumeState()["logSeq"] != 1 {
		t.Fatal(s.ResumeState())
	}
	got := s.ResumeStateAt([]string{"a"})
	path, _ := got["path"].([]string)
	if len(path) != 1 || path[0] != "a" || got["logSeq"] != 1 {
		t.Fatal(got)
	}
	log := control.NewResumeWireLog()
	if err := log.Record(control.ResumeEntry{Seq: 1, Wire: ">\na:1\n.\n"}); err != nil {
		t.Fatal(err)
	}
	child := control.ResumeEntry{Seq: 1, Wire: ">\nk:1\n.\n", SessionID: "sess", Path: []string{"a"}, ID: "a"}
	if err := log.Record(child); err != nil {
		t.Fatal(err)
	}
	if log.HighestSeq() != 1 {
		t.Fatal(log.HighestSeq())
	}
	spine, err := log.WiresAfter(0)
	if err != nil || !strings.Contains(spine, "seq/v1") {
		t.Fatal(err, spine)
	}
	sliced, err := log.WiresAfterIdentity(0, child)
	if err != nil || !strings.Contains(sliced, "slice/v1") || strings.Contains(sliced, "seq/v1") {
		t.Fatal(err, sliced)
	}
}

func TestEarlySliceStaysOrphan(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"p1"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1\n.\n")
	if s.Seat([]string{"p1"}).State() != "partial" || s.Seat([]string{"p1"}).Reason() != "orphan" {
		t.Fatal(s.Seat([]string{"p1"}).State(), s.Seat([]string{"p1"}).Reason())
	}
	jsonEqual(t, s.Seat([]string{"p1"}).Value(), map[string]any{"k": 1})
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n>p1\n<\n.\n")
	if s.Seat([]string{"p1"}).State() != "steady" {
		t.Fatal(s.Seat([]string{"p1"}).State(), s.Seat([]string{"p1"}).Reason())
	}
	raw, _ := json.Marshal(s.Value())
	if !strings.Contains(string(raw), `"k":1`) {
		t.Fatal(string(raw))
	}
}

func TestProjectionLeavesWhenOmitted(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n#p1\nk:aa\n.\n")
	if s.Seat([]string{"p1"}).Reason() != "projected" {
		t.Fatal(s.Seat([]string{"p1"}))
	}
	_ = s.Ingest(seq(s, "spine", 2))
	_ = s.Ingest(">\nz:1\n.\n")
	if s.Seat([]string{"p1"}).State() != "absent" || s.Seat([]string{"p1"}).Reason() != "left" {
		t.Fatal(s.Seat([]string{"p1"}).State(), s.Seat([]string{"p1"}).Reason())
	}
}

func TestCrossSocketDownKeepsJoin(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	if _, err := s.OpenSlice(map[string]any{"path": []string{"b"}, "id": "b", "mode": "split", "role": "producer"}); err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1\n.\n")
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n>a\n<\n.\n")
	job, err := s.Join(map[string]any{"paths": [][]string{{"a"}}, "logSeq": 1})
	if err != nil || job.Status() != "satisfied" {
		t.Fatal(err, job)
	}
	s.TransportDown()
	if s.Seat([]string{"a"}).Transport() != "down" || s.Seat([]string{"a"}).State() != "steady" {
		t.Fatal(s.Seat([]string{"a"}).Transport(), s.Seat([]string{"a"}).State())
	}
	if job.Status() != "satisfied" || s.Seat([]string{"b"}).Transport() != "up" {
		t.Fatal(job.Status(), s.Seat([]string{"b"}).Transport())
	}
	s.TransportUp()
	if s.Seat([]string{"a"}).Transport() != "up" {
		t.Fatal(s.Seat([]string{"a"}).Transport())
	}
}

func TestReplacingAnAttachedGraftIsRestored(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1\n.\n")
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n>a\n<\n.\n")
	tree, _ := s.Value().(map[string]any)
	tree["a"] = map[string]any{"replaced": true}
	_ = s.Ingest(seq(s, "spine", 2))
	_ = s.Ingest(">\nkeep:2\n.\n")
	if !strings.Contains(strings.Join(*errors, ","), "SEAT_SPAN_COVERS_GRAFT") {
		t.Fatal(*errors)
	}
	raw, _ := json.Marshal(s.Value())
	if !strings.Contains(string(raw), `"k":1`) || s.Seat([]string{"a"}).State() != "steady" {
		t.Fatal(string(raw), s.Seat([]string{"a"}).State())
	}
}

func TestParentCycleIsRejected(t *testing.T) {
	s := NewSession(Options{Seats: true})
	if _, err := s.OpenSlice(map[string]any{"path": []string{"a"}, "parent": []string{"b"}, "role": "producer"}); err != nil {
		t.Fatal(err)
	}
	_, err := s.OpenSlice(map[string]any{"path": []string{"b"}, "parent": []string{"a"}, "role": "producer"})
	se, ok := err.(*Error)
	if !ok || se.Code != "SLICE_PARENT_CYCLE" {
		t.Fatal(err)
	}
}

func TestShellKeysRemainBesideChild(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n>a\nshell:1\n<\n.\n")
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:2\n.\n")
	raw, _ := json.Marshal(s.Value())
	text := string(raw)
	if !strings.Contains(text, `"shell":1`) || !strings.Contains(text, `"k":2`) {
		t.Fatal(text)
	}
	jsonEqual(t, s.Seat([]string{"a"}).Value(), map[string]any{"k": 2})
}

func TestEpochContinuesAfterLeaveAndResetsAfterAbort(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1\n.\n")
	_ = s.Ingest(hello(s, "a", []string{"a"}, map[string]any{"epoch": 2}))
	if !strings.Contains(strings.Join(*errors, ","), "SLICE_HELLO_CONFLICT") {
		t.Fatal(*errors)
	}
	if s.ResumeStateAt([]string{"a"})["epoch"] != 0 {
		t.Fatal(s.ResumeStateAt([]string{"a"}))
	}
	s.Seat([]string{"a"}).Leave()
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "a", 2))
	_ = s.Ingest(">\nk:2\n.\n")
	if s.Seat([]string{"a"}).LogSeq() != 2 {
		t.Fatal(s.Seat([]string{"a"}).LogSeq())
	}
	s.Seat([]string{"a"}).Abort("stop")
	_ = s.Ingest(hello(s, "a", []string{"a"}, map[string]any{"epoch": 3}))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:3\n.\n")
	if s.Seat([]string{"a"}).LogSeq() != 1 || s.ResumeStateAt([]string{"a"})["epoch"] != 3 {
		t.Fatal(s.Seat([]string{"a"}).LogSeq(), s.ResumeStateAt([]string{"a"}))
	}
}

func TestPathLostAndRootMismatch(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1\n.\n")
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n>a\n<\n.\n")
	if s.Seat([]string{"a"}).State() != "steady" {
		t.Fatal(s.Seat([]string{"a"}).State())
	}
	_ = s.Ingest(seq(s, "spine", 2))
	_ = s.Ingest(">\n&a\n.\n")
	if s.Seat([]string{"a"}).Reason() != "path-lost" || s.Seat([]string{"a"}).State() != "partial" {
		t.Fatal(s.Seat([]string{"a"}).Reason(), s.Seat([]string{"a"}).State())
	}
	jsonEqual(t, s.Seat([]string{"a"}).Value(), map[string]any{"k": 1})
	_ = s.Ingest(hello(s, "b", []string{"b"}, map[string]any{"root": "array"}))
	_ = s.Ingest(seq(s, "b", 1))
	_ = s.Ingest("-\n:1\n.\n")
	_ = s.Ingest(seq(s, "spine", 3))
	_ = s.Ingest(">\n>b\n<\n.\n")
	if !strings.Contains(strings.Join(*errors, ","), "SEAT_ROOT_MISMATCH") {
		t.Fatal(*errors)
	}
	if s.Seat([]string{"b"}).Reason() != "root-mismatch" || s.Seat([]string{"b"}).State() != "partial" {
		t.Fatal(s.Seat([]string{"b"}).Reason(), s.Seat([]string{"b"}).State())
	}
}

func TestEmptyPlaceholderKeepsIdentityAndReattaches(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n>a\n<\n.\n")
	held := s.Value().(map[string]any)["a"]
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1\n.\n")
	if !sameRef(held, s.Value().(map[string]any)["a"]) {
		t.Fatal("placeholder identity changed")
	}
	jsonEqual(t, held.(map[string]any)["k"], 1)
	_ = s.Ingest(seq(s, "spine", 2))
	_ = s.Ingest(">\n&a\n.\n")
	_ = s.Ingest(seq(s, "spine", 3))
	_ = s.Ingest(">\n>a\n<\n.\n")
	if s.Seat([]string{"a"}).State() != "steady" || s.Seat([]string{"a"}).LogSeq() != 1 {
		t.Fatal(s.Seat([]string{"a"}).State(), s.Seat([]string{"a"}).LogSeq())
	}
	jsonEqual(t, s.Seat([]string{"a"}).Value().(map[string]any)["k"], 1)
}

func TestArraySeatAttaches(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(hello(s, "b", []string{"b"}, map[string]any{"root": "array"}))
	_ = s.Ingest(seq(s, "b", 1))
	_ = s.Ingest("-\n:1\n.\n")
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n>b-\n<\n.\n")
	if s.Seat([]string{"b"}).State() != "steady" {
		t.Fatal(s.Seat([]string{"b"}).State())
	}
	jsonEqual(t, s.Value().(map[string]any)["b"], []any{1})
}

func TestBroadcastSkipsSeatInterior(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\n>box\nk:1\n<\n.\n")
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n>keep\n>box\nk:1\n<\n<\n>a\n<\n.\n")
	_ = s.Ingest(seq(s, "spine", 2))
	_ = s.Ingest("!box\nk:9\n.\n")
	tree := s.Value().(map[string]any)
	jsonEqual(t, tree["keep"].(map[string]any)["box"].(map[string]any)["k"], 9)
	jsonEqual(t, tree["a"].(map[string]any)["box"].(map[string]any)["k"], 1)
	_ = s.Ingest(seq(s, "spine", 3))
	_ = s.Ingest(">\n&keep\n.\n")
	_ = s.Ingest(seq(s, "spine", 4))
	_ = s.Ingest("!box\nk:8\n.\n")
	tree = s.Value().(map[string]any)
	jsonEqual(t, tree["a"].(map[string]any)["box"].(map[string]any)["k"], 1)
	if _, ok := tree["keep"]; ok {
		t.Fatal(tree["keep"])
	}
	if strings.Contains(strings.Join(*errors, ","), "SEAT_SPINE_INTRUSION") {
		t.Fatal(*errors)
	}
}

func TestProjectionNames(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n#\nk:1\n#p\n#p\n.\n")
	joined := strings.Join(*errors, ",")
	if !strings.Contains(joined, "PROJECTION_NAME_EMPTY") || !strings.Contains(joined, "PROJECTION_NAME_DUP") {
		t.Fatal(*errors)
	}
	if s.Seat([]string{"p"}).Reason() != "projected" || s.Seat([]string{"p2"}) != nil {
		t.Fatal(s.Seat([]string{"p"}), s.Seat([]string{"p2"}))
	}
	jsonEqual(t, s.Spine().Value(), map[string]any{"k": 1})
}

func TestEmptyPhaseAndOpenJoin(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(".\n")
	if s.Seat([]string{"a"}).LogSeq() != 1 || s.Seat([]string{"a"}).Value() != nil {
		t.Fatal(s.Seat([]string{"a"}).LogSeq(), s.Seat([]string{"a"}).Value())
	}
	nulled, err := s.Join(map[string]any{"paths": []any{[]string{"a"}}, "logSeq": 1})
	if err != nil || nulled.Status() != "satisfied" || nulled.Result()[0]["value"] != nil {
		t.Fatal(err, nulled.Status(), nulled.Result())
	}
	_ = s.Ingest(hello(s, "b", []string{"b"}, nil))
	_ = s.Ingest(seq(s, "b", 1))
	_ = s.Ingest(">\nk:1\n")
	job, err := s.Join(map[string]any{"paths": []any{[]string{"b"}}, "logSeq": 1})
	if err != nil || s.Seat([]string{"b"}).LogSeq() != 0 || job.Status() != "pending" {
		t.Fatal(err, s.Seat([]string{"b"}).LogSeq(), job)
	}
	_ = s.Ingest(".\n")
	if job.Status() != "satisfied" {
		t.Fatal(job.Status())
	}
	jsonEqual(t, job.Result()[0]["value"].(map[string]any)["k"], 1)
}

func TestFinishTailAllocatesLogSeq(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1\n")
	if s.Seat([]string{"a"}).LogSeq() != 0 {
		t.Fatal(s.Seat([]string{"a"}).LogSeq())
	}
	s.Finish()
	if s.Seat([]string{"a"}).LogSeq() != 1 {
		t.Fatal(s.Seat([]string{"a"}).LogSeq())
	}
	jsonEqual(t, s.Seat([]string{"a"}).Value().(map[string]any)["k"], 1)
}

func TestQuantumZeroYields(t *testing.T) {
	q, h := 0, 2
	s := NewSession(Options{Seats: true, Mode: "cross", QuantumLines: &q, MaxHoldLines: &h})
	frame, err := s.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(frame)
	a, err := s.OpenSlice(map[string]any{"path": []string{"a"}, "id": "a", "role": "producer", "quantumLines": 0})
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.OpenSlice(map[string]any{"path": []string{"b"}, "id": "b", "role": "producer", "quantumLines": 0})
	if err != nil {
		t.Fatal(err)
	}
	_ = a.Write("k:1\nk:2\nk:3\n.\n")
	_ = b.Write("m:1\nm:2\nm:3\n.\n")
	if !strings.Contains(s.TakeOutbound(), "yield") {
		t.Fatal("expected yield")
	}
}

func TestSnapshotSeedsOnlyWhenSeqMatchesResume(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	resume := map[string]any{
		"op": "resume", "sessionId": s.SessionID(), "id": "a",
		"fromSeq": 0, "epoch": 0, "path": []string{"a"}, "parent": nil,
	}
	frame, err := control.EncodeSliceFrame(resume)
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(frame)
	bad, err := control.EncodeSliceFrame(map[string]any{
		"op": "snapshot", "sessionId": s.SessionID(), "id": "a", "seq": 2, "tree": map[string]any{"k": 9},
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(bad)
	if !strings.Contains(strings.Join(*errors, ","), "SLICE_RESUME_MISMATCH") || s.Seat([]string{"a"}).LogSeq() != 0 || s.Seat([]string{"a"}).Value() != nil {
		t.Fatal(*errors, s.Seat([]string{"a"}).Value())
	}
	good, err := control.EncodeSliceFrame(map[string]any{
		"op": "snapshot", "sessionId": s.SessionID(), "id": "a", "seq": 0, "tree": map[string]any{"k": 1},
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(good)
	jsonEqual(t, s.Seat([]string{"a"}).Value().(map[string]any)["k"], 1)
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:2\n.\n")
	resume["fromSeq"] = 1
	again, err := control.EncodeSliceFrame(resume)
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(again)
	later, err := control.EncodeSliceFrame(map[string]any{
		"op": "snapshot", "sessionId": s.SessionID(), "id": "a", "seq": 1, "tree": map[string]any{"k": 8},
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(later)
	jsonEqual(t, s.Seat([]string{"a"}).Value().(map[string]any)["k"], 2)
	if s.Seat([]string{"a"}).LogSeq() != 1 {
		t.Fatal(s.Seat([]string{"a"}).LogSeq())
	}
}

func TestChildHelloBeforeParentStaysParentAbsent(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "child", []string{"a", "b"}, map[string]any{"parent": []string{"a"}}))
	child := s.SeatAt([]string{"a", "b"}, []string{"a"})
	if child == nil || child.Reason() != "parent-absent" || child.State() != "partial" {
		t.Fatal(child)
	}
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	if s.SeatAt([]string{"a", "b"}, []string{"a"}).Reason() != "hello" || s.Seat([]string{"a"}).Reason() != "hello" {
		t.Fatal(s.SeatAt([]string{"a", "b"}, []string{"a"}).Reason(), s.Seat([]string{"a"}).Reason())
	}
}

func TestInnerHashIsNestedProjection(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n#outer\nk:1\n>box\n#inner\nm:2\n<\n.\n")
	if s.Seat([]string{"outer"}).Reason() != "projected" {
		t.Fatal(s.Seat([]string{"outer"}))
	}
	inner := s.SeatAt([]string{"outer", "inner"}, []string{"outer"})
	if inner == nil || inner.Reason() != "projected" {
		t.Fatal(inner)
	}
	tree := s.Value().(map[string]any)
	if _, ok := tree["outer"]; ok {
		t.Fatal(tree["outer"])
	}
	if _, ok := tree["inner"]; ok {
		t.Fatal(tree["inner"])
	}
	jsonEqual(t, tree["box"].(map[string]any)["m"], 2)
}

func TestAckDroppedDotCompactAndChildDelete(t *testing.T) {
	s, errors := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	seqFrame, err := control.EncodeSeqFrame(1)
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(seqFrame)
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\nkeep:1\n>a\n<\n.\n")
	if !strings.Contains(strings.Join(*errors, ","), "SLICE_SEQ_DOUBLE") || s.Spine().LogSeq() != 1 {
		t.Fatal(*errors, s.Spine().LogSeq())
	}
	ack, err := control.EncodeSliceFrame(map[string]any{
		"op": "ack", "sessionId": s.SessionID(), "id": "spine", "seq": 9,
	})
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(ack)
	if !strings.Contains(strings.Join(*errors, ","), "SLICE_ACK_AHEAD") || s.Spine().LogSeq() != 1 {
		t.Fatal(*errors, s.Spine().LogSeq())
	}
	if _, err := s.Spine().Compact(true); err != nil {
		t.Fatal(err)
	}
	if s.Spine().LogSeq() != 1 {
		t.Fatal(s.Spine().LogSeq())
	}
	jsonEqual(t, s.Spine().Value().(map[string]any)["keep"], 1)
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nm:1\nn:2\n.\n")
	_ = s.Ingest(seq(s, "a", 2))
	_ = s.Ingest("&m\n.\n")
	child := s.Seat([]string{"a"}).Value().(map[string]any)
	if _, ok := child["m"]; ok {
		t.Fatal(child)
	}
	jsonEqual(t, child["n"], 2)
	jsonEqual(t, s.Spine().Value().(map[string]any)["keep"], 1)
	if s.Seat([]string{"a"}).LogSeq() != 2 {
		t.Fatal(s.Seat([]string{"a"}).LogSeq())
	}
	dropped := NewSession(Options{
		Seats: true, SessionID: "sess",
		OnDecide: func(ctx map[string]any) any {
			if ctx["when"] == "line" && ctx["raw"] == "." {
				return xaiop.DecideDrop
			}
			return nil
		},
	})
	frame, err := dropped.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = dropped.Ingest(frame)
	_ = dropped.Ingest(hello(dropped, "spine", nil, map[string]any{"role": "duplex"}))
	_ = dropped.Ingest(seq(dropped, "spine", 1))
	_ = dropped.Ingest(">\nk:1\n.\n")
	if dropped.Spine().LogSeq() != 0 {
		t.Fatal(dropped.Spine().LogSeq())
	}
}

func TestSliceFramesWaitForPeerCapability(t *testing.T) {
	held := NewSession(Options{Seats: true})
	seat, err := held.OpenSlice(map[string]any{"path": []string{"a"}, "id": "a", "role": "producer"})
	if err != nil {
		t.Fatal(err)
	}
	_ = seat.Write("k:1\n.\n")
	if held.TakeOutbound() != "" {
		t.Fatal("sent before peer hello")
	}
	frame, err := held.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = held.Ingest(frame)
	if !strings.Contains(held.TakeOutbound(), "k:1") {
		t.Fatal("held lines were not released")
	}
	local := NewSession(Options{Seats: true})
	peer := NewSession(Options{})
	peerHello, err := peer.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = local.Ingest(peerHello)
	_, err = local.OpenSlice(map[string]any{"path": []string{"a"}, "id": "a", "role": "producer"})
	se, ok := err.(*Error)
	if !ok || se.Code != "SLICE_PEER_CAPABILITY" || local.TakeOutbound() != "" {
		t.Fatal(err, local.TakeOutbound())
	}
}

func TestTrailingCRStaysWithFollowingLF(t *testing.T) {
	q := 1
	s := NewSession(Options{Seats: true, Mode: "cross", QuantumLines: &q})
	frame, err := s.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(frame)
	a, err := s.OpenSlice(map[string]any{"path": []string{"a"}, "id": "a", "role": "producer", "quantumLines": 1})
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.OpenSlice(map[string]any{"path": []string{"b"}, "id": "b", "role": "producer", "quantumLines": 1})
	if err != nil {
		t.Fatal(err)
	}
	_ = a.Write("k:1\r")
	_ = b.Write("m:1\n.\n")
	first := s.TakeOutbound()
	if strings.Contains(first, "k:1") || !strings.Contains(first, "m:1") {
		t.Fatal(first)
	}
	_ = a.Write("\n.\n")
	second := s.TakeOutbound()
	if !strings.Contains(second, "k:1\n.\n") {
		t.Fatal(second)
	}
	_ = a.Write("k:a\\nb\n.\n")
	if !strings.Contains(s.TakeOutbound(), "k:a\\nb\n") {
		t.Fatal("escaped newline was split")
	}
}

func TestSpineWatchOmitsUnwatchedSeat(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	s.Spine().Watch([]string{"keep"})
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\nkeep:1\n>a\n<\n.\n")
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nm:2\nn:3\n.\n")
	tree := s.Value().(map[string]any)
	jsonEqual(t, tree["keep"], 1)
	if _, ok := tree["a"]; ok {
		t.Fatal(tree["a"])
	}
	full := s.Seat([]string{"a"}).Value().(map[string]any)
	jsonEqual(t, full["m"], 2)
	jsonEqual(t, full["n"], 3)
	s.Seat([]string{"a"}).Watch([]string{"m"})
	filtered := s.Seat([]string{"a"}).Value().(map[string]any)
	jsonEqual(t, filtered["m"], 2)
	if _, ok := filtered["n"]; ok {
		t.Fatal(filtered["n"])
	}
}

func TestSocketBudgetAndSeatBudgetDoNotFireEachOther(t *testing.T) {
	s := NewSession(Options{Seats: true, SessionID: "sess"})
	socketHits, seatHits := 0, 0
	s.SocketBudget(12)
	s.OnSocketBudget(func(map[string]any) { socketHits++ })
	s.Spine().Budget(100000)
	s.Spine().OnBudget(func(stream.BufferStats) { seatHits++ })
	frame, err := s.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(frame)
	if socketHits != 1 || seatHits != 0 {
		t.Fatal(socketHits, seatHits)
	}
	other := NewSession(Options{Seats: true, SessionID: "sess"})
	socketHits2, seatHits2 := 0, 0
	other.SocketBudget(1000000)
	other.OnSocketBudget(func(map[string]any) { socketHits2++ })
	otherFrame, err := other.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = other.Ingest(otherFrame)
	_ = other.Ingest(hello(other, "spine", nil, map[string]any{"role": "duplex"}))
	other.Spine().Budget(4)
	other.Spine().OnBudget(func(stream.BufferStats) { seatHits2++ })
	_ = other.Ingest(seq(other, "spine", 1))
	_ = other.Ingest(">\nk:1\n.\n")
	if seatHits2 < 1 || socketHits2 != 0 {
		t.Fatal(seatHits2, socketHits2)
	}
}

func TestLeaveFailsPendingJoin(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(hello(s, "b", []string{"b"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1\n.\n")
	done, err := s.Join(map[string]any{"paths": [][]string{{"a"}}, "logSeq": 1})
	if err != nil || done.Status() != "satisfied" {
		t.Fatal(err, done)
	}
	latched := done.Result()
	waiting, err := s.Join(map[string]any{"paths": [][]string{{"b"}}, "logSeq": 1})
	if err != nil || waiting.Status() != "pending" {
		t.Fatal(err, waiting.Status())
	}
	s.Seat([]string{"b"}).Leave()
	if waiting.Status() != "failed" || waiting.Code() != "JOIN_SEAT_LEFT" {
		t.Fatal(waiting.Status(), waiting.Code())
	}
	if done.Status() != "satisfied" || done.Result()[0]["value"] == nil {
		t.Fatal(done.Status())
	}
	if &done.Result()[0] != &latched[0] && len(done.Result()) != len(latched) {
		t.Fatal("satisfied result changed")
	}
	jsonEqual(t, done.Result()[0]["value"], map[string]any{"k": 1})
}

func TestCloseFailsPendingJoin(t *testing.T) {
	s := NewSession(Options{Seats: true})
	job, err := s.Join(map[string]any{"paths": [][]string{{"missing"}}, "logSeq": 1})
	if err != nil || job.Status() != "pending" {
		t.Fatal(err, job)
	}
	s.Close()
	if job.Status() != "failed" || job.Code() != "JOIN_SESSION_CLOSED" {
		t.Fatal(job.Status(), job.Code())
	}
}

func TestYieldDoesNotIncreaseLogSeq(t *testing.T) {
	q := 1
	s := NewSession(Options{Seats: true, Mode: "cross", QuantumLines: &q})
	frame, err := s.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = s.Ingest(frame)
	a, err := s.OpenSlice(map[string]any{"path": []string{"a"}, "id": "a", "role": "producer", "quantumLines": 1})
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.OpenSlice(map[string]any{"path": []string{"b"}, "id": "b", "role": "producer", "quantumLines": 1})
	if err != nil {
		t.Fatal(err)
	}
	_ = a.Write(">\nk:1\nk:2\n.\n")
	_ = b.Write(">\nm:1\n.\n")
	wire := s.TakeOutbound()
	if !strings.Contains(wire, `"op":"yield"`) {
		t.Fatal(wire)
	}
	var aOps []string
	for _, frame := range strings.Split(wire, "#!xaiop/slice/v1\n")[1:] {
		var body map[string]any
		if err := json.Unmarshal([]byte(strings.SplitN(frame, "\n", 2)[0]), &body); err != nil {
			t.Fatal(err)
		}
		if body["id"] != "a" {
			continue
		}
		aOps = append(aOps, str(body["op"]))
	}
	seqCount := 0
	for _, op := range aOps {
		if op == "seq" {
			seqCount++
		}
	}
	if seqCount != 1 || !strings.Contains(strings.Join(aOps, ","), "yield") {
		t.Fatal(aOps)
	}
	if indexOf(aOps, "open") < indexOf(aOps, "yield") {
		t.Fatal(aOps)
	}
	if a.LogSeq() != 1 {
		t.Fatal(a.LogSeq())
	}
	receiver := NewSession(Options{Seats: true, SessionID: "sess"})
	recv, err := receiver.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	_ = receiver.Ingest(recv)
	_ = receiver.Ingest(hello(receiver, "a", []string{"a"}, nil))
	_ = receiver.Ingest(hello(receiver, "b", []string{"b"}, nil))
	_ = receiver.Ingest(wire)
	if receiver.Seat([]string{"a"}).LogSeq() != 1 || receiver.Seat([]string{"b"}).LogSeq() != 1 {
		t.Fatal(receiver.Seat([]string{"a"}).LogSeq(), receiver.Seat([]string{"b"}).LogSeq())
	}
	jsonEqual(t, receiver.Seat([]string{"a"}).Value(), map[string]any{"k": 2})
}

func indexOf(items []string, want string) int {
	for i, item := range items {
		if item == want {
			return i
		}
	}
	return -1
}

func TestKeptSpanSharesLivePointers(t *testing.T) {
	var calls []string
	s := NewSession(Options{
		Seats: true, SessionID: "sess",
		AnnotationSpan: []xaiop.AnnotationSpanHandler{
			func(line string, meta map[string]any) (any, bool) {
				calls = append(calls, str(meta["annotation"]))
				return xaiop.AnnotationSpanKeep, true
			},
		},
	})
	frame, _ := s.HelloFrame()
	_ = s.Ingest(frame)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\npre:1\n#outer\n>box\n#inner\n>m\nz:1\n<\n<\n.\n")
	if len(calls) != 1 || calls[0] != "outer" {
		t.Fatal(calls)
	}
	spine := s.Spine().Value().(map[string]any)
	outer := s.Seat([]string{"outer"})
	inner := s.SeatAt([]string{"outer", "inner"}, []string{"outer"})
	if outer.Reason() != "projected" || inner.Reason() != "projected" {
		t.Fatal(outer.Reason(), inner.Reason())
	}
	if !sameRef(outer.Value().(map[string]any)["box"], spine["box"]) {
		t.Fatal("outer box is not the live object")
	}
	box := outer.Value().(map[string]any)["box"].(map[string]any)
	if !sameRef(inner.Value().(map[string]any)["m"], box["m"]) {
		t.Fatal("inner m is not a pointer into the outer object")
	}
	escaped := s.Spine().EscapePaths()
	if !containsString(escaped, "box") || containsString(escaped, "pre") {
		t.Fatal(escaped)
	}
}

func TestNoUserSpanDoesNotEscapeProjection(t *testing.T) {
	s, _ := harness(t)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\npre:1\n#p\nk:1\n.\n")
	if s.Seat([]string{"p"}).Reason() != "projected" || len(s.Spine().EscapePaths()) != 0 {
		t.Fatal(s.Seat([]string{"p"}).Reason(), s.Spine().EscapePaths())
	}
}

func TestSpanHandlersFirstDecisiveWins(t *testing.T) {
	var seen []string
	s := NewSession(Options{
		Seats: true, SessionID: "sess",
		AnnotationSpan: []xaiop.AnnotationSpanHandler{
			func(string, map[string]any) (any, bool) {
				seen = append(seen, "a")
				return xaiop.AnnotationSpanKeep, true
			},
			func(string, map[string]any) (any, bool) {
				seen = append(seen, "b")
				return map[string]any{"hit": 2}, true
			},
			func(string, map[string]any) (any, bool) {
				seen = append(seen, "c")
				return map[string]any{"hit": 3}, true
			},
		},
	})
	frame, _ := s.HelloFrame()
	_ = s.Ingest(frame)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n#x\nhit:0\n.\n")
	if strings.Join(seen, ",") != "a,b" {
		t.Fatal(seen)
	}
	jsonEqual(t, s.Spine().Value(), map[string]any{"hit": 2})
	if !containsString(s.Spine().EscapePaths(), "hit") {
		t.Fatal(s.Spine().EscapePaths())
	}
}

func TestNullSpanDropsRegion(t *testing.T) {
	drop := false
	s := NewSession(Options{
		Seats: true, SessionID: "sess",
		AnnotationSpan: []xaiop.AnnotationSpanHandler{
			func(string, map[string]any) (any, bool) {
				if drop {
					return nil, true
				}
				return xaiop.AnnotationSpanKeep, true
			},
		},
	})
	frame, _ := s.HelloFrame()
	_ = s.Ingest(frame)
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n#p\nk:1\nm:2\n.\n")
	if s.Seat([]string{"p"}).Reason() != "projected" {
		t.Fatal(s.Seat([]string{"p"}))
	}
	drop = true
	_ = s.Ingest(seq(s, "spine", 2))
	_ = s.Ingest(">\n#p\nk:1\nm:2\n.\n")
	if s.Seat([]string{"p"}).State() != "absent" || s.Seat([]string{"p"}).Reason() != "left" {
		t.Fatal(s.Seat([]string{"p"}).State(), s.Seat([]string{"p"}).Reason())
	}
	value := s.Spine().Value().(map[string]any)
	if _, ok := value["k"]; ok {
		t.Fatal(value)
	}
	if s.Spine().State() != "steady" || len(s.Spine().EscapePaths()) != 0 {
		t.Fatal(s.Spine().State(), s.Spine().EscapePaths())
	}
}

func TestNullSpanKeepsGraft(t *testing.T) {
	var errors []string
	s := NewSession(Options{
		Seats: true, SessionID: "sess",
		OnSeatError: func(err *Error) { errors = append(errors, err.Code) },
		AnnotationSpan: []xaiop.AnnotationSpanHandler{
			func(string, map[string]any) (any, bool) { return nil, true },
		},
	})
	frame, _ := s.HelloFrame()
	_ = s.Ingest(frame)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1\n.\n")
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n>a\n<\n.\n")
	_ = s.Ingest(seq(s, "spine", 2))
	_ = s.Ingest(">\n#note\ngone:1\n>a\nzz:9\n<\n.\n")
	if !containsString(errors, "SEAT_SPAN_COVERS_GRAFT") || s.Seat([]string{"a"}).State() != "steady" {
		t.Fatal(errors, s.Seat([]string{"a"}).State())
	}
	jsonEqual(t, s.Seat([]string{"a"}).Value(), map[string]any{"k": 1})
	session := s.Value().(map[string]any)
	if _, ok := session["gone"]; ok {
		t.Fatal(session)
	}
}

func TestRemountSpanIgnoresGraftKeys(t *testing.T) {
	var errors []string
	s := NewSession(Options{
		Seats: true, SessionID: "sess",
		OnSeatError: func(err *Error) { errors = append(errors, err.Code) },
		AnnotationSpan: []xaiop.AnnotationSpanHandler{
			func(string, map[string]any) (any, bool) {
				return map[string]any{"a": map[string]any{"replaced": true}, "keep": 3}, true
			},
		},
	})
	frame, _ := s.HelloFrame()
	_ = s.Ingest(frame)
	_ = s.Ingest(hello(s, "a", []string{"a"}, nil))
	_ = s.Ingest(seq(s, "a", 1))
	_ = s.Ingest(">\nk:1\n.\n")
	_ = s.Ingest(hello(s, "spine", nil, map[string]any{"role": "duplex"}))
	_ = s.Ingest(seq(s, "spine", 1))
	_ = s.Ingest(">\n>a\n<\n.\n")
	_ = s.Ingest(seq(s, "spine", 2))
	_ = s.Ingest(">\n#note\n>a\nzz:9\n<\ngone:1\n.\n")
	if !containsString(errors, "SEAT_SPAN_COVERS_GRAFT") {
		t.Fatal(errors)
	}
	jsonEqual(t, s.Seat([]string{"a"}).Value(), map[string]any{"k": 1})
	session := s.Value().(map[string]any)
	jsonEqual(t, session["keep"], 3)
	if !containsString(s.Spine().EscapePaths(), "a") || !containsString(s.Spine().EscapePaths(), "keep") {
		t.Fatal(s.Spine().EscapePaths())
	}
	note := s.Seat([]string{"note"})
	if note.Reason() != "projected" || !sameRef(note.Value().(map[string]any)["a"], session["a"]) {
		t.Fatal(note.Reason(), note.Value())
	}
}

func TestYieldedPhaseIsResentWhole(t *testing.T) {
	q := 1
	s := NewSession(Options{Seats: true, Mode: "cross", QuantumLines: &q, SessionID: "sess"})
	log := control.NewResumeWireLog()
	s.SetResumeLog(log)
	frame, err := s.HelloFrame()
	if err != nil {
		t.Fatal(err)
	}
	if err := s.Ingest(frame); err != nil {
		t.Fatal(err)
	}
	a, err := s.OpenSlice(map[string]any{"path": []string{"a"}, "id": "a", "role": "producer", "quantumLines": 1})
	if err != nil {
		t.Fatal(err)
	}
	b, err := s.OpenSlice(map[string]any{"path": []string{"b"}, "id": "b", "role": "producer", "quantumLines": 1})
	if err != nil {
		t.Fatal(err)
	}
	_ = a.Write("k:1\nk:2\n")
	_ = b.Write("m:1\n.\n")
	sent := s.TakeOutbound()
	if !strings.Contains(sent, "yield") || a.LogSeq() != 0 || log.HighestSeq() != 0 {
		t.Fatal(sent, a.LogSeq(), log.HighestSeq())
	}
	replay, err := s.ResumeWire(0, []string{"a"})
	if err != nil || !strings.Contains(replay, "#!xaiop/slice/v1") || !strings.Contains(replay, "k:1\nk:2\n") || strings.Contains(replay, "yield") {
		t.Fatal(err, replay)
	}
	_ = a.Write(".\n")
	_ = s.TakeOutbound()
	if a.LogSeq() != 1 {
		t.Fatal(a.LogSeq())
	}
	stored, err := log.WiresAfterIdentity(0, control.ResumeEntry{SessionID: "sess", Path: []string{"a"}, ID: "a"})
	if err != nil || !strings.Contains(stored, "k:1\nk:2\n.\n") || strings.Contains(stored, "#!xaiop/seq/v1") {
		t.Fatal(err, stored)
	}
}

func containsString(items []string, want string) bool {
	for _, item := range items {
		if item == want {
			return true
		}
	}
	return false
}
