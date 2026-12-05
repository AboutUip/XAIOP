package control

import (
	"encoding/json"
	"strings"
)

// DemuxStep is one event in appearance order: a frame or a document line.
type DemuxStep struct {
	Text  string
	Frame *Frame
}

// DemuxResult is the output of ControlDemux.Push / Flush.
type DemuxResult struct {
	WireText string
	Frames   []*Frame
	Errors   []*ControlError
	Steps    []DemuxStep
}

// ControlDemux peels #! frames; remainder is document wire text.
type ControlDemux struct {
	carry                  []byte
	pendingHeader          *Frame
	skipBodyAfterBadHeader string
	skipNextEmptyWireLine  bool
	steps                  []DemuxStep
}

// NewControlDemux creates an empty demuxer.
func NewControlDemux() *ControlDemux {
	return &ControlDemux{}
}

// Push ingests text and returns peeled wire + frames.
func (d *ControlDemux) Push(text string, finalizeBodies bool) DemuxResult {
	var frames []*Frame
	var errors []*ControlError
	var wireParts []string
	d.steps = d.steps[:0]

	if text != "" {
		// Amortized O(1) per byte — the former `carry += text` was O(n²) on chunked feeds.
		d.carry = append(d.carry, text...)
	}
	if d.pendingHeader == nil && d.peelFrameSplit() {
		errors = append(errors, &ControlError{
			Message: "slice frame split a document line",
			Code:    "SLICE_FRAME_SPLIT",
		})
	}

	start := 0
	for start < len(d.carry) {
		nl := indexByteFrom(d.carry, start, '\n')
		if nl < 0 {
			break
		}
		line := d.carry[start:nl]
		if len(line) > 0 && line[len(line)-1] == '\r' {
			line = line[:len(line)-1]
		}
		rawLineWithNl := d.carry[start : nl+1]
		start = nl + 1
		d.handleCompleteLine(string(line), string(rawLineWithNl), &wireParts, &frames, &errors)
	}
	if start > 0 {
		n := copy(d.carry, d.carry[start:])
		d.carry = d.carry[:n]
	}

	if finalizeBodies {
		d.finalizePending(&wireParts, &frames, &errors)
	} else if d.pendingHeader != nil && len(d.carry) > 0 {
		carryStr := string(d.carry)
		if looksCompleteJSON(carryStr) {
			d.completeFrame(carryStr, &frames)
			d.pendingHeader = nil
			d.carry = d.carry[:0]
			d.skipNextEmptyWireLine = true
		}
	} else if d.skipBodyAfterBadHeader != "" && len(d.carry) > 0 {
		d.skipBodyAfterBadHeader = ""
		d.carry = d.carry[:0]
		d.skipNextEmptyWireLine = true
	}

	return DemuxResult{
		WireText: joinWireParts(wireParts),
		Frames:   frames,
		Errors:   errors,
		Steps:    append([]DemuxStep(nil), d.steps...),
	}
}

func (d *ControlDemux) peelFrameSplit() bool {
	buf := string(d.carry)
	i := 0
	for i < len(buf) {
		nl := strings.IndexByte(buf[i:], '\n')
		end := len(buf)
		if nl >= 0 {
			end = i + nl
		}
		line := buf[i:end]
		if strings.HasSuffix(line, "\r") {
			line = line[:len(line)-1]
		}
		bang := strings.Index(line, "#!")
		if bang > 0 && headerRE.MatchString(line[bang:]) {
			d.carry = []byte(buf[i+bang:])
			return true
		}
		if nl < 0 {
			return false
		}
		i = end + 1
	}
	return false
}

func indexByteFrom(b []byte, from int, c byte) int {
	for i := from; i < len(b); i++ {
		if b[i] == c {
			return i
		}
	}
	return -1
}

func joinWireParts(parts []string) string {
	switch len(parts) {
	case 0:
		return ""
	case 1:
		return parts[0]
	}
	n := 0
	for _, p := range parts {
		n += len(p)
	}
	var b strings.Builder
	b.Grow(n)
	for _, p := range parts {
		b.WriteString(p)
	}
	return b.String()
}

// Flush ends the stream and completes pending bodies.
func (d *ControlDemux) Flush() DemuxResult {
	return d.Push("", true)
}

// HasPending reports incomplete control state.
func (d *ControlDemux) HasPending() bool {
	return len(d.carry) > 0 || d.pendingHeader != nil || d.skipBodyAfterBadHeader != ""
}

func (d *ControlDemux) handleCompleteLine(
	line, rawLineWithNl string,
	wireParts *[]string,
	frames *[]*Frame,
	errors *[]*ControlError,
) {
	if d.skipBodyAfterBadHeader != "" {
		d.skipBodyAfterBadHeader = ""
		return
	}
	if d.pendingHeader != nil {
		d.completeFrame(line, frames)
		d.pendingHeader = nil
		return
	}
	if IsSDKControlLine(line) {
		header := ParseControlHeader(line)
		if header == nil {
			*errors = append(*errors, &ControlError{
				Message: "malformed control header: " + line,
				Code:    "CONTROL_HEADER_MALFORMED",
				Header:  line,
			})
			d.skipBodyAfterBadHeader = line
			return
		}
		d.pendingHeader = header
		return
	}
	if line == "" && d.skipNextEmptyWireLine {
		d.skipNextEmptyWireLine = false
		return
	}
	d.skipNextEmptyWireLine = false
	*wireParts = append(*wireParts, rawLineWithNl)
	d.steps = append(d.steps, DemuxStep{Text: rawLineWithNl})
}

func (d *ControlDemux) finalizePending(wireParts *[]string, frames *[]*Frame, errors *[]*ControlError) {
	if len(d.carry) > 0 {
		rem := string(d.carry)
		d.carry = d.carry[:0]
		if d.pendingHeader != nil {
			d.completeFrame(rem, frames)
			d.pendingHeader = nil
			return
		}
		if d.skipBodyAfterBadHeader != "" {
			d.skipBodyAfterBadHeader = ""
			return
		}
		if IsSDKControlLine(rem) {
			header := ParseControlHeader(rem)
			if header == nil {
				*errors = append(*errors, &ControlError{
					Message: "malformed control header: " + rem,
					Code:    "CONTROL_HEADER_MALFORMED",
					Header:  rem,
				})
			} else {
				d.pendingHeader = header
				d.completeFrame("", frames)
				d.pendingHeader = nil
			}
			return
		}
		*wireParts = append(*wireParts, rem)
		d.steps = append(d.steps, DemuxStep{Text: rem})
		return
	}
	if d.skipBodyAfterBadHeader != "" {
		d.skipBodyAfterBadHeader = ""
		return
	}
	if d.pendingHeader != nil {
		d.completeFrame("", frames)
		d.pendingHeader = nil
	}
}

func (d *ControlDemux) completeFrame(body string, frames *[]*Frame) {
	h := d.pendingHeader
	if h == nil {
		return
	}
	frame := &Frame{
		NS:      h.NS,
		Name:    h.Name,
		Version: h.Version,
		ID:      h.ID,
		Header:  h.Header,
		Body:    body,
		Raw:     h.Header + "\n" + body,
	}
	*frames = append(*frames, frame)
	d.steps = append(d.steps, DemuxStep{Frame: frame})
}

func looksCompleteJSON(text string) bool {
	t := strings.TrimSpace(text)
	if t == "" {
		return true
	}
	var v any
	return json.Unmarshal([]byte(t), &v) == nil
}
