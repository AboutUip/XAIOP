package control

import (
	"fmt"
	"strings"
)

// ResumeLogError is a ResumeWireLog sequencing failure.
type ResumeLogError struct {
	Message string
	Code    string
	Seq     int
}

func (e *ResumeLogError) Error() string {
	if e == nil {
		return "resume log error"
	}
	return e.Message
}

// ResumeEntry is one outbound phase record.
type ResumeEntry struct {
	Seq       int
	Wire      string
	Committed any
	SessionID string
	Parent    []string
	Path      []string
	ID        string
}

// ResumeWireLog stores producer-side phase wire for resume.
type ResumeWireLog struct {
	entries []ResumeEntry
	lanes   map[string][]ResumeEntry
}

// NewResumeWireLog creates an empty log.
func NewResumeWireLog() *ResumeWireLog {
	return &ResumeWireLog{}
}

// Size returns entry count.
func (l *ResumeWireLog) Size() int { return len(l.entries) }

// HighestSeq returns the last recorded seq (0 if empty).
func (l *ResumeWireLog) HighestSeq() int {
	if len(l.entries) == 0 {
		return 0
	}
	return l.entries[len(l.entries)-1].Seq
}

// Record appends a strictly-increasing seq entry.
func (l *ResumeWireLog) Record(entry ResumeEntry) error {
	if entry.Seq < 1 {
		return fmt.Errorf("ResumeWireLog.record requires seq >= 1")
	}
	if entry.Wire == "" && entry.Seq > 0 {
		// wire may be empty string legitimately; only reject non-string via type — Go is typed
	}
	last := l.HighestSeq()
	key := laneKey(entry)
	rows := l.entries
	if key != "" {
		if l.lanes == nil {
			l.lanes = map[string][]ResumeEntry{}
		}
		rows = l.lanes[key]
		if len(rows) == 0 {
			last = 0
		} else {
			last = rows[len(rows)-1].Seq
		}
	}
	if entry.Seq <= last {
		return &ResumeLogError{
			Message: fmt.Sprintf("ResumeWireLog seq must be strictly increasing (got %d, last %d)", entry.Seq, last),
			Code:    "RESUME_LOG_SEQ",
			Seq:     entry.Seq,
		}
	}
	if key != "" {
		l.lanes[key] = append(rows, entry)
		return nil
	}
	l.entries = append(l.entries, entry)
	return nil
}

// WiresAfter returns stamped wires with seq > fromSeq.
func (l *ResumeWireLog) WiresAfter(fromSeq int) (string, error) {
	return l.joinAfter(fromSeq, true)
}

// WiresAfterRaw returns raw wires with seq > fromSeq (no stamp).
func (l *ResumeWireLog) WiresAfterRaw(fromSeq int) (string, error) {
	return l.joinAfter(fromSeq, false)
}

func (l *ResumeWireLog) joinAfter(fromSeq int, stamp bool) (string, error) {
	if fromSeq < 0 {
		return "", fmt.Errorf("wires_after requires non-negative integer fromSeq")
	}
	out := ""
	for _, e := range l.entries {
		if e.Seq <= fromSeq {
			continue
		}
		if stamp {
			s, err := StampWireWithLogSeq(e.Seq, e.Wire)
			if err != nil {
				return "", err
			}
			out += s
		} else {
			out += e.Wire
		}
	}
	return out, nil
}

// WiresAfterIdentity returns a child slice's wire, stamped with slice seq frames.
func (l *ResumeWireLog) WiresAfterIdentity(fromSeq int, entry ResumeEntry) (string, error) {
	if fromSeq < 0 {
		return "", fmt.Errorf("wires_after requires non-negative integer fromSeq")
	}
	key := laneKey(entry)
	if key == "" {
		if entry.ID == "" {
			return l.joinAfter(fromSeq, true)
		}
		out := ""
		for _, e := range l.entries {
			if e.Seq <= fromSeq || e.ID != entry.ID {
				continue
			}
			frame, err := EncodeSliceFrame(map[string]any{
				"op": "seq", "sessionId": e.SessionID, "id": e.ID, "seq": e.Seq,
			})
			if err != nil {
				return "", err
			}
			out += frame + e.Wire
		}
		return out, nil
	}
	rows := l.lanes[key]
	out := ""
	for _, e := range rows {
		if e.Seq <= fromSeq {
			continue
		}
		id := e.ID
		if id == "" {
			id = strings.Join(e.Path, ".")
		}
		frame, err := EncodeSliceFrame(map[string]any{
			"op": "seq", "sessionId": e.SessionID, "id": id, "seq": e.Seq,
		})
		if err != nil {
			return "", err
		}
		out += frame + e.Wire
	}
	return out, nil
}

func laneKey(entry ResumeEntry) string {
	if len(entry.Path) == 0 && len(entry.Parent) == 0 {
		return ""
	}
	return entry.SessionID + "|" + strings.Join(entry.Parent, ">") + "|" + strings.Join(entry.Path, ">")
}
func (l *ResumeWireLog) Clear() *ResumeWireLog {
	l.entries = nil
	l.lanes = nil
	return l
}

// MergeSeatsResumeState overlays a seat cursor on the connection resume map.
// seq stays the control-plane cursor. logSeq, path, and epoch come from the seat slice.
// outbound is written only when non-nil, including zero.
func MergeSeatsResumeState(base, slice map[string]any, inbound int, outbound *int) map[string]any {
	if slice == nil {
		return nil
	}
	out := map[string]any{}
	for k, v := range base {
		out[k] = v
	}
	for k, v := range slice {
		out[k] = v
	}
	seq := 0
	if base != nil {
		switch n := base["seq"].(type) {
		case int:
			seq = n
		case float64:
			seq = int(n)
		}
	}
	out["seq"] = seq
	if logSeq, ok := slice["logSeq"]; ok {
		out["logSeq"] = logSeq
	}
	out["inboundSeq"] = inbound
	if path, ok := slice["path"].([]string); ok {
		out["path"] = append([]string(nil), path...)
	} else if _, ok := out["path"]; !ok {
		out["path"] = []string{}
	}
	if parent, ok := slice["parent"].([]string); ok {
		out["parent"] = append([]string(nil), parent...)
	}
	if epoch, ok := slice["epoch"]; ok {
		out["epoch"] = epoch
	} else if _, ok := out["epoch"]; !ok {
		out["epoch"] = 0
	}
	if outbound != nil {
		out["outboundSeq"] = *outbound
	}
	return out
}
