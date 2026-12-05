package seat

import (
	"encoding/json"
	"os"
	"path/filepath"
	"runtime"
	"strings"
	"testing"

	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop"
	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/control"
	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/stream"
)

func loadCases(t *testing.T) []map[string]any {
	t.Helper()
	_, file, _, ok := runtime.Caller(0)
	if !ok {
		t.Fatal("caller")
	}
	path := filepath.Join(filepath.Dir(file), "..", "..", "..", "conformance", "seat", "cases.json")
	raw, err := os.ReadFile(path)
	if err != nil {
		t.Fatal(err)
	}
	var cases []map[string]any
	if err := json.Unmarshal(raw, &cases); err != nil {
		t.Fatal(err)
	}
	return cases
}

func num(v any) int {
	switch n := v.(type) {
	case float64:
		return int(n)
	case int:
		return n
	default:
		return 0
	}
}

func paths(v any) [][]string {
	raw, _ := v.([]any)
	out := make([][]string, 0, len(raw))
	for _, item := range raw {
		out = append(out, pathOf(item))
	}
	return out
}

func TestConformance(t *testing.T) {
	for _, item := range loadCases(t) {
		item := item
		t.Run(str(item["name"]), func(t *testing.T) {
			runCase(t, item)
		})
	}
}

func runCase(t *testing.T, item map[string]any) {
	q := 32
	if item["quantumLines"] != nil {
		q = num(item["quantumLines"])
	}
	hold := 32
	if item["maxHoldLines"] != nil {
		hold = num(item["maxHoldLines"])
	}
	epoch := num(item["epoch"])
	errors := []string{}
	var decide func(map[string]any) any
	if item["decideDrop"] != nil || item["decideInject"] == true {
		drop := str(item["decideDrop"])
		inject := item["decideInject"] == true
		decide = func(ctx map[string]any) any {
			if ctx["when"] != "line" {
				return nil
			}
			if drop != "" && str(ctx["raw"]) == drop {
				return xaiop.DecideDrop
			}
			if inject && str(ctx["raw"]) == "INJECT" {
				return "#!xaiop/slice/v1\n{\"op\":\"seq\",\"sessionId\":\"sess\",\"id\":\"b\",\"seq\":1}\n>\nm:9\n.\n"
			}
			return nil
		}
	}
	var spans []xaiop.AnnotationSpanHandler
	if item["span"] == "null" {
		spans = []xaiop.AnnotationSpanHandler{func(string, map[string]any) (any, bool) { return nil, true }}
	} else if item["span"] == "keep" {
		spans = []xaiop.AnnotationSpanHandler{func(string, map[string]any) (any, bool) { return xaiop.AnnotationSpanKeep, true }}
	} else if item["span"] == "remount" {
		spans = []xaiop.AnnotationSpanHandler{func(string, map[string]any) (any, bool) {
			return map[string]any{"a": map[string]any{"replaced": true}, "keep": 3}, true
		}}
	}
	s := NewSession(Options{
		Seats: item["seats"] == true, SessionID: "sess", Mode: str(item["mode"]),
		QuantumLines: &q, MaxHoldLines: &hold, Epoch: &epoch, OnDecide: decide,
		SymbolKeys: item["symbolKeys"] == true,
		AnnotationSpan: spans,
		OnSeatError:    func(err *Error) { errors = append(errors, err.Code) },
	})
	socketHits := 0
	seatHits := 0
	if item["socketBudget"] != nil {
		s.SocketBudget(num(item["socketBudget"]))
		s.OnSocketBudget(func(map[string]any) { socketHits++ })
	}
	s.Spine().OnBudget(func(stream.BufferStats) { seatHits++ })
	var resumeLog *control.ResumeWireLog
	if item["resumeLog"] == true {
		resumeLog = control.NewResumeWireLog()
		s.SetResumeLog(resumeLog)
	}
	if item["sessionHello"] == true {
		frame, err := s.HelloFrame()
		if err != nil {
			t.Fatal(err)
		}
		if err := s.Ingest(frame); err != nil {
			t.Fatal(err)
		}
	}
	limits := 0
	s.Spine().OnLimit(func(map[string]any) { limits++ })

	if open, ok := item["open"].(map[string]any); ok {
		_, err := s.OpenSlice(map[string]any{"path": pathOf(open["path"]), "role": open["role"]})
		se, ok := err.(*Error)
		if !ok || se.Code != str(item["error"]) {
			t.Fatalf("open %v", err)
		}
		return
	}
	if spec, ok := item["join"].(map[string]any); ok && item["steps"] == nil {
		job, err := s.Join(map[string]any{
			"paths": paths(spec["paths"]), "logSeq": num(spec["logSeq"]), "requirePresent": spec["requirePresent"] == true,
		})
		if item["error"] != nil {
			se, ok := err.(*Error)
			if !ok || se.Code != str(item["error"]) {
				t.Fatal(err)
			}
			return
		}
		if err != nil {
			t.Fatal(err)
		}
		if item["joinStatus"] != nil && job.Status() != str(item["joinStatus"]) {
			t.Fatal(job.Status())
		}
		if item["joinCode"] != nil && job.Code() != str(item["joinCode"]) {
			t.Fatal(job.Code())
		}
		return
	}
	if item["openWrite"] != nil {
		frame, err := s.HelloFrame()
		if err != nil {
			t.Fatal(err)
		}
		_ = s.Ingest(frame)
		writes := []any{}
		switch v := item["openWrite"].(type) {
		case []any:
			writes = v
		case map[string]any:
			writes = []any{v}
		}
		for _, raw := range writes {
			write := raw.(map[string]any)
			seat, err := s.OpenSlice(map[string]any{
				"path": pathOf(write["path"]), "id": write["id"], "role": "producer", "quantumLines": q,
			})
			if err != nil {
				t.Fatal(err)
			}
			if err := seat.Write(str(write["text"])); err != nil {
				t.Fatal(err)
			}
		}
		wire := strings.ReplaceAll(s.TakeOutbound(), ": ", ":")
		if item["outboundOmits"] != nil && strings.Contains(wire, str(item["outboundOmits"])) {
			t.Fatal(wire)
		}
		if has, ok := item["outboundHas"].([]any); ok {
			for _, needle := range has {
				if !strings.Contains(wire, str(needle)) {
					t.Fatal(wire)
				}
			}
		}
		return
	}
	if item["expectCapabilitiesOmits"] != nil {
		for _, cap := range s.Capabilities() {
			if cap == str(item["expectCapabilitiesOmits"]) {
				t.Fatal("advertised")
			}
		}
	}
	var job *Join
	var budgetHits []string
	steps, _ := item["steps"].([]any)
	for _, raw := range steps {
		step := raw.(map[string]any)
		if body, ok := step["slice"].(map[string]any); ok {
			body["sessionId"] = s.SessionID()
			frame, err := control.EncodeSliceFrame(body)
			if err != nil {
				t.Fatal(err)
			}
			_ = s.Ingest(frame)
		}
		if step["text"] != nil {
			_ = s.Ingest(str(step["text"]))
		}
		if step["finish"] == true {
			s.Finish()
		}
		if step["close"] == true {
			s.Close()
		}
		if step["transport"] == "down" {
			s.TransportDown()
		}
		if step["transport"] == "up" {
			s.TransportUp()
		}
		if spec, ok := step["lanes"].(map[string]any); ok {
			if err := s.Lanes(spec); err != nil {
				if se, ok := err.(*Error); ok {
					errors = append(errors, se.Code)
				}
			}
		}
		if spec, ok := step["openSlice"].(map[string]any); ok {
			_, err := s.OpenSlice(spec)
			if se, ok := err.(*Error); ok {
				errors = append(errors, se.Code)
			}
		}
		if take, ok := step["take"].(map[string]any); ok {
			wire := strings.ReplaceAll(s.TakeOutbound(), ": ", ":")
			if take["empty"] == true && wire != "" {
				t.Fatal(wire)
			}
			if take["omits"] != nil && strings.Contains(wire, str(take["omits"])) {
				t.Fatal(wire)
			}
			if has, ok := take["has"].([]any); ok {
				for _, needle := range has {
					if !strings.Contains(wire, str(needle)) {
						t.Fatal(wire)
					}
				}
			}
			if order, ok := take["order"].([]any); ok {
				at := 0
				for _, part := range order {
					found := strings.Index(wire[at:], str(part))
					if found < 0 {
						t.Fatal(wire)
					}
					at += found + len(str(part))
				}
			}
		}
		if spec, ok := step["writePhase"].(map[string]any); ok {
			seat := s.SeatAt(pathOf(spec["path"]), pathOf(spec["parent"]))
			if err := seat.WritePhase(spec["value"]); err != nil {
				t.Fatal(err)
			}
		}
		if spec, ok := step["write"].(map[string]any); ok {
			seat := s.SeatAt(pathOf(spec["path"]), pathOf(spec["parent"]))
			if err := seat.Write(str(spec["text"])); err != nil {
				if se, ok := err.(*Error); ok {
					errors = append(errors, se.Code)
				}
			}
		}
		if step["treeLimit"] != nil {
			s.Spine().TreeLimit(num(step["treeLimit"]))
		}
		if watch, ok := step["watch"].(map[string]any); ok {
			target := s.Spine()
			if watch["seat"] != nil {
				target = s.Seat(pathOf(watch["seat"]))
			}
			target.Watch(pathOf(watch["path"]))
		}
		if budget, ok := step["budget"].(map[string]any); ok {
			target := s.Spine()
			if budget["seat"] != nil {
				target = s.Seat(pathOf(budget["seat"]))
			}
			target.Budget(num(budget["n"]))
			raw, _ := json.Marshal(budget["seat"])
			key := string(raw)
			target.OnBudget(func(stream.BufferStats) { budgetHits = append(budgetHits, key) })
		}
		if hits, ok := step["budgetHits"].(map[string]any); ok {
			raw, _ := json.Marshal(hits["seat"])
			key := string(raw)
			n := 0
			for _, hit := range budgetHits {
				if hit == key {
					n++
				}
			}
			if n != num(hits["n"]) {
				t.Fatalf("budget hits %d", n)
			}
		}
		if spec, ok := step["bufferLength"].(map[string]any); ok {
			target := s.Spine()
			if spec["seat"] != nil {
				target = s.Seat(pathOf(spec["seat"]))
			}
			if target.BufferLength() != num(spec["n"]) {
				t.Fatalf("buffer %d", target.BufferLength())
			}
		}
		if phases, ok := step["phaseCount"].(map[string]any); ok {
			seat := s.SeatAt(pathOf(phases["seat"]), pathOf(phases["parent"]))
			if seat.PhaseEvents() != num(phases["n"]) {
				t.Fatalf("phases %d", seat.PhaseEvents())
			}
		}
		if step["sameRef"] != nil {
			path := pathOf(step["sameRef"])
			left := dig(s.Value(), path)
			right := dig(s.Value(), path)
			if !sameRef(left, right) {
				t.Fatal("graft pointer")
			}
		}
		if compact, ok := step["compact"].(map[string]any); ok {
			target := s.Spine()
			if compact["seat"] != nil {
				target = s.Seat(pathOf(compact["seat"]))
			}
			_, _ = target.Compact(compact["dropHistory"] != false)
		}
		if spec, ok := step["join"].(map[string]any); ok {
			var err error
			job, err = s.Join(map[string]any{
				"paths": paths(spec["paths"]), "logSeq": num(spec["logSeq"]), "requirePresent": spec["requirePresent"] == true,
			})
			if err != nil {
				t.Fatal(err)
			}
		}
		if step["error"] != nil && !strings.Contains(strings.Join(errors, ","), str(step["error"])) {
			t.Fatalf("missing %s in %v", step["error"], errors)
		}
		if step["quiet"] == true && len(errors) != 0 {
			t.Fatal(errors)
		}
		if spine, ok := step["spine"].(map[string]any); ok {
			if spine["state"] != nil && s.Spine().State() != str(spine["state"]) {
				t.Fatal(s.Spine().State())
			}
			if spine["reason"] != nil && s.Spine().Reason() != str(spine["reason"]) {
				t.Fatal(s.Spine().Reason())
			}
			if spine["logSeq"] != nil && s.Spine().LogSeq() != num(spine["logSeq"]) {
				t.Fatal(s.Spine().LogSeq())
			}
			if _, ok := spine["value"]; ok {
				jsonEqual(t, s.Spine().Value(), spine["value"])
			}
		}
		if seatSpec, ok := step["seat"].(map[string]any); ok {
			seat := s.SeatAt(pathOf(seatSpec["path"]), pathOf(seatSpec["parent"]))
			if seat == nil {
				t.Fatal("missing seat")
			}
			if seatSpec["state"] != nil && seat.State() != str(seatSpec["state"]) {
				t.Fatal(seat.State())
			}
			if seatSpec["reason"] != nil && seat.Reason() != str(seatSpec["reason"]) {
				t.Fatal(seat.Reason())
			}
			if seatSpec["logSeq"] != nil && seat.LogSeq() != num(seatSpec["logSeq"]) {
				t.Fatal(seat.LogSeq())
			}
			if seatSpec["epoch"] != nil && seat.Epoch() != num(seatSpec["epoch"]) {
				t.Fatal(seat.Epoch())
			}
			if seatSpec["transport"] != nil && seat.Transport() != str(seatSpec["transport"]) {
				t.Fatal(seat.Transport())
			}
			if _, ok := seatSpec["value"]; ok {
				jsonEqual(t, seat.Value(), seatSpec["value"])
			}
		}
		if step["seatMissing"] != nil && s.Seat(pathOf(step["seatMissing"])) != nil {
			t.Fatal("seat should be missing")
		}
		if step["joinStatus"] != nil && job.Status() != str(step["joinStatus"]) {
			t.Fatal(job.Status())
		}
		if step["joinCode"] != nil && job.Code() != str(step["joinCode"]) {
			t.Fatal(job.Code())
		}
		if step["sessionValue"] != nil {
			jsonEqual(t, s.Value(), step["sessionValue"])
		}
		if step["socketHits"] != nil && socketHits != num(step["socketHits"]) {
			t.Fatal(socketHits)
		}
		if step["seatHits"] != nil && seatHits != num(step["seatHits"]) {
			t.Fatal(seatHits)
		}
		if step["seatHitsMin"] != nil && seatHits < num(step["seatHitsMin"]) {
			t.Fatal(seatHits)
		}
		if step["eventsEmpty"] == true && len(s.Spine().Events()) != 0 {
			t.Fatalf("events %v", s.Spine().Events())
		}
		if step["limitQuiet"] == true && limits != 0 {
			t.Fatal(limits)
		}
		if step["escapeEmpty"] == true && len(s.Spine().EscapePaths()) != 0 {
			t.Fatal(s.Spine().EscapePaths())
		}
		if step["escapeHas"] != nil && !containsString(s.Spine().EscapePaths(), str(step["escapeHas"])) {
			t.Fatal(s.Spine().EscapePaths())
		}
		if step["escapeOmits"] != nil && containsString(s.Spine().EscapePaths(), str(step["escapeOmits"])) {
			t.Fatal(s.Spine().EscapePaths())
		}
		if spec, ok := step["resumeAfter"].(map[string]any); ok && resumeLog != nil {
			wire, err := resumeLog.WiresAfterIdentity(num(spec["fromSeq"]), control.ResumeEntry{
				SessionID: s.SessionID(),
				Path:      pathOf(spec["path"]),
				Parent:    pathOf(spec["parent"]),
				ID:        str(spec["id"]),
			})
			if err != nil {
				t.Fatal(err)
			}
			if spec["omits"] != nil && strings.Contains(wire, str(spec["omits"])) {
				t.Fatal(wire)
			}
			if has, ok := spec["has"].([]any); ok {
				for _, needle := range has {
					if !strings.Contains(wire, str(needle)) {
						t.Fatal(wire)
					}
				}
			}
		}
		if jv, ok := step["joinValue"].(map[string]any); ok {
			jsonEqual(t, job.Result()[num(jv["index"])]["value"], jv["value"])
		}
		if step["valueOmits"] != nil {
			raw, _ := json.Marshal(s.Value())
			if strings.Contains(string(raw), `"`+str(step["valueOmits"])+`"`) {
				t.Fatal(string(raw))
			}
		}
		if step["limitNotified"] == true && limits < 1 {
			t.Fatal("limit not notified")
		}
	}
}
