// Package seat is the opt-in multi-slice session.
// Protocol stays 0.7.0. Seats false does not advertise xaiop/slice/v1.
package seat

import (
	"encoding/json"
	"reflect"
	"strings"

	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop"
	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/control"
	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/stream"
)

const Capability = "xaiop/slice/v1"

var ops = map[string]bool{
	"hello": true, "seq": true, "open": true, "yield": true,
	"ack": true, "resume": true, "snapshot": true, "leave": true, "abort": true,
}

// Error is a soft or thrown seat failure. Code is the stable string.
type Error struct {
	Code string
	Msg  string
}

func (e *Error) Error() string {
	if e.Msg == "" {
		return e.Code
	}
	return e.Msg
}

// Options configures a session. Zero values keep the Node defaults.
type Options struct {
	Seats          bool
	Mode           string
	QuantumLines   *int
	MaxHoldLines   *int
	SymbolKeys     bool
	SessionID      string
	Epoch          *int
	Role           string
	OnSeatError    func(*Error)
	OnDecide       func(map[string]any) any
	AnnotationSpan []xaiop.AnnotationSpanHandler
}

// Session is one parent tree with lane seats and projection seats.
type Session struct {
	seatsEnabled       bool
	mode               string
	quantumLines       int
	maxHoldLines       int
	symbolKeys         bool
	sessionID          string
	epoch              int
	role               string
	onSeatError        func(*Error)
	annotationSpans    []xaiop.AnnotationSpanHandler
	byID               map[string]*rec
	byIdentity         map[string]*rec
	order              []*rec
	joins              []*job
	mounts             [][]string
	listeners          map[string][]func(map[string]any)
	spine              *rec
	gate               *xaiop.DecideGate
	ingest             *control.ControlIngest
	boundID            string
	expectSeq          *int
	doubleStamp        bool
	seatMode           bool
	helloSeen          bool
	peerSlice          bool
	held               string
	lineCarry          string
	spineStack         []string
	skipSpineBroadcast bool
	graftsLifted       bool
	outbound           string
	resumeLog          *control.ResumeWireLog
	socketBudget       int
	socketBytes        int
	socketHot          bool
	onSocketBudget     func(map[string]any)
	closed             bool
}

// NewSession builds a session. Seats stay off unless Options.Seats is true.
func NewSession(opts Options) *Session {
	s := &Session{
		seatsEnabled: opts.Seats,
		mode:         "cross",
		quantumLines: 32,
		maxHoldLines: 32,
		symbolKeys:   opts.SymbolKeys,
		sessionID:    "sess",
		role:         "duplex",
		onSeatError:  opts.OnSeatError,
		byID:         map[string]*rec{},
		byIdentity:   map[string]*rec{},
		listeners:    map[string][]func(map[string]any){},
	}
	if opts.Mode == "split" {
		s.mode = "split"
	}
	if opts.QuantumLines != nil {
		s.quantumLines = *opts.QuantumLines
	}
	if opts.MaxHoldLines != nil {
		s.maxHoldLines = *opts.MaxHoldLines
	}
	if opts.SessionID != "" {
		s.sessionID = opts.SessionID
	}
	if opts.Epoch != nil {
		s.epoch = *opts.Epoch
	}
	if opts.Role != "" {
		s.role = opts.Role
	}
	for _, kind := range []string{"phase", "state", "enter", "leave", "abort"} {
		s.listeners[kind] = nil
	}
	if opts.OnDecide != nil {
		s.gate = xaiop.NewDecideGate(opts.SymbolKeys, []func(map[string]any) any{opts.OnDecide})
	}
	s.annotationSpans = normalizeSpans(opts.AnnotationSpan)
	s.spine = s.makeEngine(nil, nil)
	s.order = append(s.order, s.spine)
	handlers := &control.Handlers{
		OnSession: func(body any, _ *control.Frame) { s.onSession(asMap(body)) },
		OnSeq:     func(any, *control.Frame) { s.doubleStamp = true },
		OnControlError: func(err *control.ControlError) {
			code := "CONTROL_ERROR"
			msg := ""
			if err != nil {
				if err.Code != "" {
					code = err.Code
				}
				msg = err.Message
			}
			s.soft(code, msg)
			if code == "SLICE_FRAME_SPLIT" {
				s.abortBound(code)
			}
		},
	}
	if opts.Seats {
		handlers.OnSlice = func(body any, _ *control.Frame) { s.onSlice(asMap(body)) }
	}
	s.ingest = control.NewControlIngest(handlers)
	return s
}

// Spine returns the root seat.
func (s *Session) Spine() *Seat { return s.spine.api }

// SessionID returns the current session id.
func (s *Session) SessionID() string { return s.sessionID }

// Capabilities lists advertised control capabilities.
func (s *Session) Capabilities() []string {
	caps := []string{
		control.CapTypesV1, control.CapSessionV1, control.CapResumeV1,
		control.CapAckV1, control.CapSnapshotV1, control.CapSeqV1,
	}
	if s.seatsEnabled {
		caps = append(caps, Capability)
	}
	return caps
}

// OpenSlice binds a lane seat.
func (s *Session) OpenSlice(opts map[string]any) (*Seat, error) {
	if s.closed {
		return nil, &Error{Code: "LANE_CLOSED", Msg: "session is closed"}
	}
	if !s.seatsEnabled {
		return nil, &Error{Code: "SLICE_PEER_CAPABILITY", Msg: "seats are off"}
	}
	if s.helloSeen && !s.peerSlice {
		return nil, &Error{Code: "SLICE_PEER_CAPABILITY", Msg: "peer did not advertise slice/v1"}
	}
	if opts["streamProcessing"] == false {
		return nil, &Error{Code: "SEAT_REQUIRES_STREAM", Msg: "seats require stream processing"}
	}
	path := pathOf(opts["path"])
	parent := []string{}
	if opts["parent"] != nil {
		parent = pathOf(opts["parent"])
	}
	role := "producer"
	if opts["role"] != nil {
		role = str(opts["role"])
	}
	if len(path) > 0 && role != "producer" && role != "consumer" {
		return nil, &Error{Code: "SLICE_ROLE_INVALID", Msg: "child role must be producer or consumer"}
	}
	if opts["mount"] == true {
		if s.conflicts(path, parent) || s.mountConflicts(path) {
			return nil, &Error{Code: "SEAT_PATH_CONFLICT", Msg: "mount overlaps a live path"}
		}
		s.mounts = append(s.mounts, append([]string(nil), path...))
		return nil, nil
	}
	if s.conflicts(path, parent) || s.mountConflicts(path) {
		return nil, &Error{Code: "SEAT_PATH_CONFLICT", Msg: "path overlaps a live slice"}
	}
	if s.cycle(path, parent) {
		return nil, &Error{Code: "SLICE_PARENT_CYCLE", Msg: "parent chain must reach the spine"}
	}
	id := str(opts["id"])
	if id == "" {
		id = "s" + itoa(len(s.byID)+1)
	}
	token := str(opts["endpointToken"])
	if token == "" {
		token = "tok-" + id
	}
	mode := s.mode
	if opts["mode"] == "split" {
		mode = "split"
	}
	quantum := s.quantumLines
	if n, ok := asInt(opts["quantumLines"]); ok {
		quantum = n
	}
	root := "object"
	if opts["root"] == "array" {
		root = "array"
	}
	r := s.makeEngine(path, &meta{
		id: id, parent: parent, role: role, root: root, token: token,
		mode: mode, quantum: quantum, mount: opts["mount"] == true,
		spans: spansFrom(opts["annotationSpan"]),
	})
	r.state, r.reason, r.transport = "partial", "hello", "up"
	s.emit(r, "enter")
	s.emit(r, "state")
	return r.api, nil
}

// Seat looks up a lane by path under the spine parent.
func (s *Session) Seat(path []string) *Seat {
	return s.SeatAt(path, nil)
}

func (s *Session) SeatAt(path, parent []string) *Seat {
	r := s.find(path, parent)
	if r == nil {
		return nil
	}
	return r.api
}

// Ingest feeds one socket chunk. Control frames are peeled once.
func (s *Session) SocketBudget(n int) *Session {
	if n > 0 {
		s.socketBudget = n
	} else {
		s.socketBudget = 0
	}
	return s
}

func (s *Session) OnSocketBudget(fn func(map[string]any)) *Session {
	s.onSocketBudget = fn
	return s
}

func (s *Session) noteSocketBudget(n int) {
	if !s.seatsEnabled || s.mode != "cross" || s.socketBudget <= 0 || n <= 0 {
		return
	}
	s.socketBytes += n
	if s.socketBytes >= s.socketBudget {
		if !s.socketHot {
			s.socketHot = true
			if s.onSocketBudget != nil {
				s.onSocketBudget(map[string]any{"length": s.socketBytes, "limit": s.socketBudget})
			}
		}
	} else {
		s.socketHot = false
	}
}

func (s *Session) Ingest(text string) error {
	if s.closed {
		return &Error{Code: "LANE_CLOSED", Msg: "session is closed"}
	}
	s.noteSocketBudget(len(text))
	if s.gate != nil {
		rewritten, err := s.gate.Push(text)
		if err != nil {
			return err
		}
		text = rewritten
	}
	s.ingest.PushInterleaved(text, func(wire string) {
		if s.seatsEnabled && !s.helloSeen {
			s.held += wire
			return
		}
		s.feedDocument(wire, s.seatMode)
	})
	if s.seatsEnabled && s.helloSeen && s.held != "" {
		pending := s.held
		s.held = ""
		s.feedDocument(pending, s.peerSlice && s.seatMode)
	}
	return nil
}

// Finish commits a non-empty tail that never saw a dot, and allocates one logSeq.
func (s *Session) Finish() {
	s.feedDocument(s.ingest.Flush(), s.seatMode)
	for _, r := range s.order {
		if !openTail(r.engine.Buffer()) {
			continue
		}
		if r.hasSpan {
			s.snapGrafts(r)
		}
		r.engine.Finish()
		r.logSeq++
		r.phaseOpen = false
		r.emptyPhase = false
		s.afterPhase(r)
	}
}

// Join waits until every named seat has logSeq >= cut, then latches a copy.
func (s *Session) Join(spec map[string]any) (*Join, error) {
	cut := 1
	if spec["logSeq"] != nil {
		n, ok := asInt(spec["logSeq"])
		if !ok || n < 1 {
			return nil, &Error{Code: "JOIN_CUT_INVALID", Msg: "join logSeq must be an integer >= 1"}
		}
		cut = n
	}
	j := &job{cut: cut, status: "pending", require: spec["requirePresent"] == true}
	if raw, ok := spec["paths"].([][]string); ok {
		for _, p := range raw {
			j.paths = append(j.paths, append([]string(nil), p...))
		}
	} else if raw, ok := spec["paths"].([]any); ok {
		for _, p := range raw {
			j.paths = append(j.paths, pathOf(p))
		}
	}
	if j.require {
		for _, p := range j.paths {
			if s.find(p, nil) == nil {
				j.status = "failed"
				j.code = "JOIN_SEAT_ABSENT"
				return &Join{job: j}, nil
			}
		}
	}
	s.joins = append(s.joins, j)
	s.pumpJoins()
	return &Join{job: j}, nil
}

// Value returns the spine tree with attached grafts planted on read.
func (s *Session) Value() any {
	base := s.spine.engine.LiveValue()
	if _, ok := base.(map[string]any); !ok {
		if snap, ok := s.spine.engine.Snapshot().(map[string]any); ok {
			base = snap
		} else {
			base = map[string]any{}
		}
	}
	root, _ := base.(map[string]any)
	out := root
	copied := false
	for _, r := range s.order {
		if r == s.spine || !r.attached || r.projection || root == nil {
			continue
		}
		if len(s.spine.watches) > 0 && !watchCovers(s.spine.watches, r.path) {
			if !copied {
				out = map[string]any{}
				for k, v := range root {
					out[k] = v
				}
				copied = true
			}
			if len(r.path) == 1 {
				delete(out, r.path[0])
			}
			continue
		}
		if r.adopted != nil && sameRef(dig(root, r.path), r.adopted) {
			continue
		}
		child, ok := r.engine.LiveValue().(map[string]any)
		if !ok {
			if r.shell == nil {
				if other := r.engine.LiveValue(); other != nil {
					plant(out, r.path, other)
				}
			}
			continue
		}
		if r.shell != nil {
			if !copied {
				out = map[string]any{}
				for k, v := range root {
					out[k] = v
				}
				copied = true
			}
			merged := map[string]any{}
			for k, v := range r.shell {
				merged[k] = v
			}
			for k, v := range child {
				merged[k] = v
			}
			plant(out, r.path, merged)
		} else {
			plant(out, r.path, child)
		}
	}
	if len(s.spine.watches) > 0 {
		return filterWatched(out, s.spine.watches)
	}
	return out
}

// Close fails joins that are still pending.
func (s *Session) Close() {
	s.closed = true
	for _, j := range s.joins {
		if j.status == "pending" {
			j.status = "failed"
			j.code = "JOIN_SESSION_CLOSED"
		}
	}
}

// TransportDown marks the cross socket down. Split seats stay up.
func (s *Session) TransportDown() { s.markTransport("", "down") }

// TransportUp marks the cross socket up again.
func (s *Session) TransportUp() { s.markTransport("", "up") }

func (s *Session) markTransport(id, transport string) {
	if id != "" {
		if r := s.byID[id]; r != nil {
			r.transport = transport
		}
		return
	}
	for _, r := range s.order {
		if r.mode != "split" {
			r.transport = transport
		}
	}
}

// TakeOutbound runs the cross scheduler and returns the wire to send.
func (s *Session) TakeOutbound() string {
	s.schedule()
	out := s.outbound
	s.outbound = ""
	return out
}

// HelloFrame encodes the session hello, including slice/v1 when seats are on.
func (s *Session) HelloFrame() (string, error) {
	return control.EncodeSessionFrame(map[string]any{
		"sessionId":    s.sessionID,
		"role":         s.role,
		"capabilities": s.Capabilities(),
		"epoch":        s.epoch,
	})
}

// ResumeState returns the spine cursor. ResumeStateAt returns one slice.
func (s *Session) ResumeState() map[string]any {
	return s.resumeState(s.spine)
}

func (s *Session) ResumeStateAt(path []string) map[string]any {
	r := s.find(path, nil)
	if r == nil {
		return nil
	}
	return s.resumeState(r)
}

// SetResumeLog attaches the producer phase log. Nil detaches it.
func (s *Session) SetResumeLog(log *control.ResumeWireLog) { s.resumeLog = log }

// ResumeWire replays closed phases after fromSeq. An open yielded phase is sent again from its first line.
// A nil path is the spine.
func (s *Session) ResumeWire(fromSeq int, path []string) (string, error) {
	r := s.spine
	if path != nil {
		r = s.find(path, nil)
		if r == nil {
			return "", nil
		}
	}
	out := ""
	if s.resumeLog != nil {
		wire, err := s.resumeLog.WiresAfterIdentity(fromSeq, control.ResumeEntry{
			SessionID: s.sessionID, Parent: r.parent, Path: r.path, ID: r.id,
		})
		if err != nil {
			return "", err
		}
		out += wire
	}
	if r.phaseSend && r.openWire != "" && r.outSeq > fromSeq {
		rest := ""
		take := 0
		for i := r.qAt; i < len(r.queue); i++ {
			rest += r.queue[i] + "\n"
			take++
			if r.queue[i] == "." {
				break
			}
		}
		wire := r.openWire + rest
		frame, err := control.EncodeSliceFrame(map[string]any{
			"op": "seq", "sessionId": s.sessionID, "id": r.id, "seq": r.outSeq,
		})
		if err != nil {
			return "", err
		}
		out += frame + wire
		if take > 0 {
			r.queue = append(r.queue[:r.qAt], r.queue[r.qAt+take:]...)
		}
		if strings.HasSuffix(wire, ".\n") {
			r.openWire = wire
			r.logSeq = r.outSeq
			r.phaseSend = false
			s.recordClosed(r)
		} else {
			r.openWire = wire
		}
	}
	return out, nil
}

func (s *Session) recordClosed(r *rec) {
	wire := r.openWire
	r.openWire = ""
	if s.resumeLog == nil || wire == "" {
		return
	}
	_ = s.resumeLog.Record(control.ResumeEntry{
		Seq: r.logSeq, Wire: wire, SessionID: s.sessionID,
		Parent: append([]string(nil), r.parent...), Path: append([]string(nil), r.path...), ID: r.id,
	})
}

func (s *Session) resumeState(r *rec) map[string]any {
	var parent any
	if len(r.parent) > 0 {
		parent = append([]string(nil), r.parent...)
	}
	return map[string]any{
		"sessionId": s.sessionID,
		"parent":    parent,
		"path":      append([]string(nil), r.path...),
		"logSeq":    r.logSeq,
		"epoch":     r.epoch,
	}
}

// Lanes locks cross or split after the first hello.
func (s *Session) Lanes(opts map[string]any) error {
	if s.helloSeen && opts["mode"] != nil && str(opts["mode"]) != s.mode {
		return &Error{Code: "LANE_MODE_LOCKED", Msg: "lane mode is locked"}
	}
	if opts["mode"] == "split" || opts["mode"] == "cross" {
		s.mode = str(opts["mode"])
	}
	return nil
}

func (s *Session) makeEngine(path []string, m *meta) *rec {
	r := &rec{
		path: append([]string(nil), path...), state: "absent", transport: "up", epoch: s.epoch,
		role: "duplex", root: "object", mode: "cross", quantum: 32,
	}
	if len(path) == 0 {
		r.id, r.state, r.reason, r.attached = "spine", "partial", "hello", true
	}
	if m != nil {
		r.id, r.parent, r.role, r.root = m.id, append([]string(nil), m.parent...), m.role, m.root
		r.token, r.mode, r.quantum, r.mount, r.projection = m.token, m.mode, m.quantum, m.mount, m.projection
	}
	var handlers []xaiop.AnnotationSpanHandler
	if m == nil || !m.projection {
		handlers = append(handlers, s.annotationSpans...)
		if m != nil {
			handlers = append(handlers, m.spans...)
		}
	}
	r.hasSpan = len(handlers) > 0
	hooks := stream.Hooks{SymbolKeys: s.symbolKeys}
	if r.hasSpan {
		captured := append([]xaiop.AnnotationSpanHandler(nil), handlers...)
		hooks.AnnotationSpan = []xaiop.AnnotationSpanHandler{func(line string, meta map[string]any) (any, bool) {
			result := any(xaiop.AnnotationSpanKeep)
			dropped := false
			for _, fn := range captured {
				if fn == nil {
					continue
				}
				ret, ok := fn(line, meta)
				if !ok || ret == xaiop.AnnotationSpanKeep {
					continue
				}
				result = ret
				dropped = ret == nil
				break
			}
			r.spanCalls = append(r.spanCalls, spanCall{ret: result, drop: dropped, keep: !dropped && result == xaiop.AnnotationSpanKeep, meta: meta})
			if dropped {
				return nil, true
			}
			return result, true
		}}
	}
	r.engine = stream.NewDotCheckpointEngine(hooks)
	r.api = &Seat{s: s, rec: r}
	if r.id != "" {
		s.byID[r.id] = r
	}
	s.byIdentity[identityKey(r.parent, r.path)] = r
	if len(path) > 0 {
		s.order = append(s.order, r)
	}
	return r
}

func (s *Session) onSession(body map[string]any) {
	s.helloSeen = true
	s.peerSlice = false
	if caps, ok := body["capabilities"].([]any); ok {
		for _, c := range caps {
			if c == Capability {
				s.peerSlice = true
			}
		}
	}
	s.seatMode = s.seatsEnabled && s.peerSlice
	if id := str(body["sessionId"]); id != "" {
		s.sessionID = id
	}
	if n, ok := asInt(body["epoch"]); ok {
		s.epoch = n
	}
}

func (s *Session) onSlice(body map[string]any) {
	op := str(body["op"])
	if op == "" {
		s.soft("SLICE_PAYLOAD", "slice frame requires op")
		return
	}
	if !ops[op] {
		s.soft("SLICE_UNKNOWN_OP", "unknown slice op "+op)
		return
	}
	if !s.helloSeen {
		s.soft("SLICE_NO_SESSION", "slice frame before session hello")
		return
	}
	switch op {
	case "hello":
		s.helloSlice(body)
	case "seq":
		s.seqSlice(body)
	case "open":
		s.boundID = str(body["id"])
	case "yield":
		s.boundID = ""
	case "leave":
		s.leaveID(str(body["id"]))
	case "abort":
		s.abortID(str(body["id"]), str(body["code"]))
	case "ack":
		s.ack(body)
	case "resume":
		s.resume(body)
	case "snapshot":
		s.snapshot(body)
	}
}

func (s *Session) helloSlice(body map[string]any) {
	path := pathOf(body["path"])
	parent := []string{}
	if body["parent"] != nil {
		parent = pathOf(body["parent"])
	}
	ep, epOK := asInt(body["epoch"])
	if str(body["id"]) == "" || str(body["sessionId"]) == "" || str(body["role"]) == "" || !epOK {
		s.soft("SLICE_PAYLOAD", "hello is missing fields")
		return
	}
	if len(path) == 0 {
		s.spine.id = str(body["id"])
		if body["endpointToken"] != nil {
			s.spine.token = str(body["endpointToken"])
		}
		s.spine.role = str(body["role"])
		s.byID[s.spine.id] = s.spine
		s.spine.state, s.spine.reason = "partial", "hello"
		s.emit(s.spine, "enter")
		s.emit(s.spine, "state")
		return
	}
	role := str(body["role"])
	if role != "producer" && role != "consumer" {
		s.soft("SLICE_ROLE_INVALID", "bad role")
		return
	}
	if ep < s.epoch {
		s.soft("SLICE_EPOCH_STALE", "stale epoch")
		return
	}
	existing := s.byID[str(body["id"])]
	if existing == nil {
		existing = s.find(path, parent)
	}
	if existing != nil && existing != s.spine {
		if existing.state != "absent" {
			if ep > existing.epoch {
				s.soft("SLICE_HELLO_CONFLICT", "epoch bump requires leave or abort")
				return
			}
			tokenClash := existing.token != "" && body["endpointToken"] != nil && existing.token != str(body["endpointToken"])
			if pathKey(existing.path) != pathKey(path) || pathKey(existing.parent) != pathKey(parent) || tokenClash {
				code := "SLICE_HELLO_CONFLICT"
				if tokenClash {
					code = "SLICE_DUAL_WRITER"
				}
				s.soft(code, "hello conflicts with a live slice")
				return
			}
			return
		}
		if ep > existing.epoch {
			existing.logSeq = 0
			existing.epoch = ep
		}
		existing.state, existing.reason = "partial", "hello"
		if body["endpointToken"] != nil {
			existing.token = str(body["endpointToken"])
		}
		s.emit(existing, "enter")
		s.emit(existing, "state")
		return
	}
	if s.conflicts(path, parent) {
		s.soft("SEAT_PATH_CONFLICT", "path overlaps")
		return
	}
	if s.cycle(path, parent) {
		s.soft("SLICE_PARENT_CYCLE", "parent chain must reach the spine")
		return
	}
	root := "object"
	if body["root"] == "array" {
		root = "array"
	}
	r := s.makeEngine(path, &meta{
		id: str(body["id"]), parent: parent, role: role, root: root,
		token: str(body["endpointToken"]), mode: s.mode, quantum: s.quantumLines,
	})
	r.state = "partial"
	r.parentAbsent = len(parent) > 0 && s.seatByPath(parent) == nil
	if r.parentAbsent {
		r.reason = "parent-absent"
	} else {
		r.reason = "hello"
	}
	r.epoch = ep
	s.emit(r, "enter")
	s.emit(r, "state")
	s.releaseChildren(path)
}

func (s *Session) releaseChildren(path []string) {
	parentRec := s.seatByPath(path)
	if parentRec == nil || parentRec.state == "absent" {
		return
	}
	for _, r := range s.order {
		if !r.parentAbsent || pathKey(r.parent) != pathKey(path) {
			continue
		}
		if s.cycle(r.path, r.parent) {
			continue
		}
		r.parentAbsent = false
		r.reason = "hello"
		r.state = "partial"
		s.emit(r, "state")
		s.refreshOne(r)
	}
}

func (s *Session) seqSlice(body map[string]any) {
	r := s.byID[str(body["id"])]
	if r == nil {
		s.soft("SLICE_NOT_FOUND", "seq for unknown slice")
		return
	}
	n, ok := asInt(body["seq"])
	if !ok || n < 1 {
		s.soft("SLICE_PAYLOAD", "bad seq")
		return
	}
	if s.doubleStamp {
		s.doubleStamp = false
		s.soft("SLICE_SEQ_DOUBLE", "seq stamped twice")
	}
	if n != r.logSeq+1 && !(r.logSeq == 0 && n == 1) {
		s.soft("SLICE_SEQ_GAP", "slice seq gap")
		return
	}
	s.boundID = str(body["id"])
	s.expectSeq = &n
	r.phaseOpen = true
	if r.state == "steady" {
		r.state, r.reason = "partial", "phase-open"
		s.emit(r, "state")
	}
}

func paddedHash(line string) bool {
	if line == "" || (line[0] != ' ' && line[0] != '\t') {
		return false
	}
	trimmed := strings.TrimLeft(line, " \t")
	return strings.HasPrefix(trimmed, "#") && !strings.HasPrefix(trimmed, "#!")
}

func (s *Session) feedDocument(wire string, seated bool) {
	for _, line := range s.completeLines(wire) {
		if seated && s.boundID == "" {
			s.soft("SLICE_UNBOUND_LINE", "document line without a slice binding")
			continue
		}
		var r *rec
		if seated {
			r = s.byID[s.boundID]
		} else {
			r = s.spine
		}
		if r == nil {
			continue
		}
		if len(r.path) == 0 && s.skipSpineBroadcast {
			if line != "." {
				continue
			}
			s.skipSpineBroadcast = false
			s.closePhase(r)
			continue
		}
		if len(r.path) == 0 && strings.HasPrefix(line, "!") && len(line) > 1 {
			switch s.broadcastAction(line[1:]) {
			case "skip":
				s.skipSpineBroadcast = true
				continue
			case "lift":
				s.liftGrafts()
			}
		}
		if len(r.path) == 0 && s.blocksSpine(line) {
			continue
		}
		if s.seatsEnabled && paddedHash(line) {
			continue
		}
		if line == "." && r.hasSpan {
			s.snapGrafts(r)
		}
		_ = r.engine.Push(line + "\n")
		if line == "." {
			s.closePhase(r)
		}
	}
}

func (s *Session) closePhase(r *rec) {
	if s.graftsLifted {
		s.restoreGrafts()
	}
	if s.expectSeq != nil {
		r.logSeq = *s.expectSeq
	} else {
		r.logSeq++
	}
	r.phaseOpen = false
	empty := true
	for _, line := range lastPhaseLines(r.engine.Buffer()) {
		if line != "" {
			empty = false
			break
		}
	}
	r.emptyPhase = empty
	s.afterPhase(r)
	s.boundID = ""
	s.expectSeq = nil
}

func (s *Session) hitsSeat(path []string) bool {
	key := pathKey(path)
	for _, r := range s.order {
		if r == s.spine || !r.attached || r.projection || len(r.path) == 0 {
			continue
		}
		if pathKey(r.path) == key || (isPrefix(r.path, path) && len(r.path) < len(path)) {
			return true
		}
	}
	return false
}

func (s *Session) blocksSpine(line string) bool {
	enterNamed := strings.HasPrefix(line, ">") && len(line) > 1 && !(strings.HasSuffix(line, "-") && len(line) > 2)
	if strings.HasPrefix(line, "@") || strings.HasPrefix(line, "=") {
		if s.hitsSeat(wireSegments(line[1:])) {
			s.soft("SEAT_SPINE_INTRUSION", "spine write entered a seat")
			return true
		}
	} else if enterNamed && s.hitsSeat(append(append([]string{}, s.spineStack...), line[1:])) {
		s.soft("SEAT_SPINE_INTRUSION", "spine write entered a seat")
		return true
	} else if s.hitsSeat(s.spineStack) && line != "." && line != "<" && !strings.HasPrefix(line, "<") && !strings.HasPrefix(line, "&") {
		s.soft("SEAT_SPINE_INTRUSION", "spine write entered a seat")
		return true
	}
	s.moveSpineCursor(line)
	return false
}

func (s *Session) moveSpineCursor(line string) {
	switch {
	case line == ".":
		s.spineStack = nil
	case line == ">" || line == "-":
		s.spineStack = append(s.spineStack, "")
	case strings.HasPrefix(line, ">") && strings.HasSuffix(line, "-") && len(line) > 2:
		s.spineStack = append(s.spineStack, line[1:len(line)-1])
	case strings.HasPrefix(line, ">") && len(line) > 1:
		s.spineStack = append(s.spineStack, line[1:])
	case line == "<":
		if len(s.spineStack) > 0 {
			s.spineStack = s.spineStack[:len(s.spineStack)-1]
		}
	case strings.HasPrefix(line, "<"):
		name := line[1:]
		for len(s.spineStack) > 0 && s.spineStack[len(s.spineStack)-1] != name {
			s.spineStack = s.spineStack[:len(s.spineStack)-1]
		}
		if len(s.spineStack) > 0 {
			s.spineStack = s.spineStack[:len(s.spineStack)-1]
		}
	case strings.HasPrefix(line, "=") || strings.HasPrefix(line, "@"):
		s.spineStack = wireSegments(line[1:])
	}
}

func copyInto(dst, src any) {
	if sameRef(dst, src) || dst == nil || src == nil {
		return
	}
	dm, dok := dst.(map[string]any)
	sm, sok := src.(map[string]any)
	if dok && sok {
		for k := range dm {
			if _, ok := sm[k]; !ok {
				delete(dm, k)
			}
		}
		for k, v := range sm {
			dm[k] = v
		}
	}
}

func openTail(text string) bool {
	lines := splitLines(text)
	for len(lines) > 0 && lines[len(lines)-1] == "" {
		lines = lines[:len(lines)-1]
	}
	if len(lines) == 0 || lines[len(lines)-1] == "." {
		return false
	}
	for _, line := range lines {
		if line != "" {
			return true
		}
	}
	return false
}

func (s *Session) broadcastAction(pathText string) string {
	segments := wireSegments(pathText)
	if len(segments) == 0 {
		return "plain"
	}
	var hits [][]any
	fragmentHits(s.spine.engine.LiveValue(), segments, nil, &hits)
	inside, outside := 0, 0
	for _, hit := range hits {
		if s.hitInside(hit) {
			inside++
		} else {
			outside++
		}
	}
	if inside == 0 {
		return "plain"
	}
	if outside == 0 {
		return "skip"
	}
	return "lift"
}

func (s *Session) hitInside(path []any) bool {
	for _, r := range s.order {
		if r == s.spine || !r.attached || r.projection || len(r.path) == 0 || len(r.path) > len(path) {
			continue
		}
		ok := true
		for i, seg := range r.path {
			got, isStr := path[i].(string)
			if !isStr || got != seg {
				ok = false
				break
			}
		}
		if ok {
			return true
		}
	}
	return false
}

func (s *Session) liftGrafts() {
	spineVal, ok := s.spine.engine.LiveValue().(map[string]any)
	if !ok {
		return
	}
	for _, r := range s.order {
		if r == s.spine || !r.attached || r.projection || len(r.path) == 0 {
			continue
		}
		node := dig(spineVal, r.path)
		if node == nil {
			continue
		}
		r.held = node
		if r.root == "array" {
			plant(spineVal, r.path, []any{})
		} else {
			plant(spineVal, r.path, map[string]any{})
		}
		r.lifted = true
		s.graftsLifted = true
	}
}

func (s *Session) restoreGrafts() {
	spineVal, _ := s.spine.engine.LiveValue().(map[string]any)
	for _, r := range s.order {
		if !r.lifted {
			continue
		}
		if spineVal != nil && r.held != nil {
			plant(spineVal, r.path, r.held)
		}
		r.lifted = false
		r.held = nil
	}
	s.graftsLifted = false
}

func fragmentHits(node any, segments []string, prefix []any, out *[][]any) {
	if len(segments) == 0 || node == nil {
		return
	}
	if list, ok := node.([]any); ok {
		for i, child := range list {
			fragmentHits(child, segments, append(append([]any{}, prefix...), i), out)
		}
		return
	}
	obj, ok := node.(map[string]any)
	if !ok {
		return
	}
	cur := any(obj)
	match := true
	for _, seg := range segments {
		m, ok := cur.(map[string]any)
		if !ok {
			match = false
			break
		}
		next, exists := m[seg]
		if !exists {
			match = false
			break
		}
		cur = next
	}
	if match {
		hit := append(append([]any{}, prefix...), anySlice(segments)...)
		*out = append(*out, hit)
	}
	for key, child := range obj {
		fragmentHits(child, segments, append(append([]any{}, prefix...), key), out)
	}
}

func anySlice(parts []string) []any {
	out := make([]any, len(parts))
	for i, part := range parts {
		out[i] = part
	}
	return out
}

func sameRef(a, b any) bool {
	if a == nil || b == nil {
		return false
	}
	va, vb := reflect.ValueOf(a), reflect.ValueOf(b)
	if va.Kind() != vb.Kind() || !va.IsValid() || !vb.IsValid() {
		return false
	}
	switch va.Kind() {
	case reflect.Map, reflect.Slice, reflect.Ptr:
		return va.Pointer() == vb.Pointer()
	default:
		return false
	}
}

func wireSegments(text string) []string {
	if text == "" {
		return nil
	}
	parts := strings.Split(text, ">")
	out := make([]string, 0, len(parts))
	for _, seg := range parts {
		if seg != "" {
			out = append(out, seg)
		}
	}
	return out
}

func (s *Session) afterPhase(r *rec) {
	if r.hasSpan {
		r.lastEscapes = r.engine.TypeCheckEscapePaths()
	}
	s.applySpanGraftPolicy(r)
	if len(r.path) == 0 {
		s.refreshGrafts()
	} else {
		s.refreshOne(r)
	}
	r.phaseEvents++
	if r.attached && !r.phaseOpen {
		r.state, r.reason = "steady", "phase-closed"
	}
	s.emit(r, "phase")
	s.emit(r, "state")
	s.noteProjections(r)
	s.pumpJoins()
	r.spanCalls = nil
}

func (s *Session) refreshGrafts() {
	for _, r := range s.order {
		if r == s.spine || r.projection {
			continue
		}
		s.refreshOne(r)
	}
}

func (s *Session) refreshOne(r *rec) {
	if r.parentAbsent {
		r.attached = false
		r.state = "partial"
		r.reason = "parent-absent"
		return
	}
	spineVal := s.spine.engine.LiveValue()
	if spineVal == nil {
		spineVal = s.spine.engine.Snapshot()
	}
	node := dig(spineVal, r.path)
	wantArray := r.root == "array"
	_, isSlice := node.([]any)
	_, isMap := node.(map[string]any)
	ok := (wantArray && isSlice) || (!wantArray && isMap)
	if !ok {
		if node != nil {
			r.attached = false
			r.state = "partial"
			r.reason = "root-mismatch"
			s.soft("SEAT_ROOT_MISMATCH", "root kind does not match")
			return
		}
		if r.attached {
			r.attached = false
			r.state = "partial"
			r.reason = "path-lost"
			return
		}
		if r.logSeq > 0 || r.phaseOpen {
			r.reason, r.state = "orphan", "partial"
		}
		return
	}
	was := r.attached
	child := r.engine.LiveValue()
	_, childIsMap := child.(map[string]any)
	nodeMap, nodeIsMap := node.(map[string]any)
	nodeSlice, nodeIsSlice := node.([]any)
	_, childIsSlice := child.([]any)
	emptyAdopt := !sameRef(node, child) && ((wantArray && nodeIsSlice && len(nodeSlice) == 0 && childIsSlice) || (!wantArray && nodeIsMap && childIsMap && len(nodeMap) == 0))
	plainShell := !was && !emptyAdopt && childIsMap && nodeIsMap && len(nodeMap) > 0
	if r.adopted != nil && sameRef(r.adopted, node) && child != nil {
		copyInto(r.adopted, child)
	} else if emptyAdopt {
		r.adopted = node
		r.shellNode = nil
		r.shell = nil
		if nodeIsMap {
			copyInto(node, child)
		} else if root, ok := spineVal.(map[string]any); ok {
			plant(root, r.path, child)
			r.adopted = child
		}
	} else if plainShell {
		r.shellNode = node
		r.shell = map[string]any{}
		for k, v := range nodeMap {
			r.shell[k] = v
		}
	} else if was && child != nil && !sameRef(node, child) && !sameRef(node, r.shellNode) {
		s.soft("SEAT_SPAN_COVERS_GRAFT", "span did not replace an attached graft")
		if root, ok := spineVal.(map[string]any); ok {
			plant(root, r.path, child)
		}
		r.shellNode = nil
		r.shell = nil
		r.adopted = nil
	} else if r.shellNode == nil && child != nil {
		if root, ok := spineVal.(map[string]any); ok {
			plant(root, r.path, child)
		}
		r.adopted = nil
	}
	r.attached = true
	if !r.phaseOpen && r.logSeq > 0 && r.state != "steady" {
		r.state, r.reason = "steady", "attached"
		s.emit(r, "state")
	}
}

func normalizeSpans(list []xaiop.AnnotationSpanHandler) []xaiop.AnnotationSpanHandler {
	out := []xaiop.AnnotationSpanHandler{}
	for _, fn := range list {
		if fn != nil {
			out = append(out, fn)
		}
	}
	return out
}

func spansFrom(value any) []xaiop.AnnotationSpanHandler {
	switch v := value.(type) {
	case xaiop.AnnotationSpanHandler:
		if v == nil {
			return nil
		}
		return []xaiop.AnnotationSpanHandler{v}
	case []xaiop.AnnotationSpanHandler:
		return normalizeSpans(v)
	case []any:
		var out []xaiop.AnnotationSpanHandler
		for _, item := range v {
			if fn, ok := item.(xaiop.AnnotationSpanHandler); ok && fn != nil {
				out = append(out, fn)
			}
		}
		return out
	default:
		return nil
	}
}

func jsonPathSegments(path string) []string {
	if path == "" {
		return nil
	}
	var out []string
	for _, part := range strings.Split(path, ".") {
		for {
			i := strings.IndexByte(part, '[')
			if i < 0 {
				break
			}
			j := strings.IndexByte(part, ']')
			if j < i {
				break
			}
			part = part[:i] + part[j+1:]
		}
		if part != "" {
			out = append(out, part)
		}
	}
	return out
}

func endsCapture(line string, depth, base int) bool {
	if line == "." {
		return true
	}
	if strings.HasPrefix(line, "=") || strings.HasPrefix(line, "@") || strings.HasPrefix(line, "!") || strings.HasPrefix(line, "?") {
		return true
	}
	if line == "<" || (strings.HasPrefix(line, "<") && len(line) > 1) {
		return depth <= base
	}
	return false
}

func remountValue(ret any) any {
	text, ok := ret.(string)
	if !ok {
		return ret
	}
	var parsed any
	if err := json.Unmarshal([]byte(text), &parsed); err != nil {
		return map[string]any{}
	}
	return parsed
}

func cloneJSON(v any) any {
	raw, err := json.Marshal(v)
	if err != nil {
		return v
	}
	var out any
	if json.Unmarshal(raw, &out) != nil {
		return v
	}
	return out
}

func pointerView(live any, container, keys []string) any {
	parent := live
	for _, seg := range container {
		obj, ok := parent.(map[string]any)
		if !ok {
			return map[string]any{}
		}
		parent = obj[seg]
	}
	if _, ok := parent.([]any); ok {
		return parent
	}
	if keys == nil {
		if obj, ok := parent.(map[string]any); ok {
			return obj
		}
		return map[string]any{}
	}
	obj, ok := parent.(map[string]any)
	if !ok {
		return map[string]any{}
	}
	out := map[string]any{}
	for _, key := range keys {
		if value, exists := obj[key]; exists {
			out[key] = value
		}
	}
	return out
}

func (s *Session) attachedSeats() []*rec {
	var rows []*rec
	for _, r := range s.order {
		if r == s.spine || !r.attached || r.projection || len(r.path) == 0 {
			continue
		}
		rows = append(rows, r)
	}
	return rows
}

func (s *Session) snapGrafts(r *rec) {
	spineVal, _ := s.spine.engine.LiveValue().(map[string]any)
	for _, graft := range s.attachedSeats() {
		if r != s.spine && !isPrefix(r.path, graft.path) {
			continue
		}
		node := dig(spineVal, graft.path)
		graft.spanNode = node
		switch node.(type) {
		case map[string]any, []any:
			graft.spanSnap = cloneJSON(node)
		default:
			graft.spanSnap = node
		}
	}
}

func (s *Session) restoreGraftSnap(graft *rec) {
	switch graft.spanNode.(type) {
	case map[string]any, []any:
	default:
		return
	}
	spineVal, ok := s.spine.engine.LiveValue().(map[string]any)
	if !ok {
		return
	}
	node := dig(spineVal, graft.path)
	if sameRef(node, graft.spanNode) {
		copyInto(node, graft.spanSnap)
		return
	}
	plant(spineVal, graft.path, graft.spanNode)
	copyInto(graft.spanNode, graft.spanSnap)
}

func (s *Session) graftExact(path []string) *rec {
	key := pathKey(path)
	for _, graft := range s.attachedSeats() {
		if pathKey(graft.path) == key {
			return graft
		}
	}
	return nil
}

func (s *Session) graftCovering(path []string) *rec {
	var found *rec
	for _, graft := range s.attachedSeats() {
		if !isPrefix(graft.path, path) {
			continue
		}
		if found == nil || len(graft.path) > len(found.path) {
			found = graft
		}
	}
	return found
}

func remountHits(owner *rec, container []string, obj any, graftPath []string) bool {
	prefix := append(append([]string(nil), owner.path...), container...)
	if isPrefix(graftPath, prefix) && len(graftPath) < len(prefix) {
		return true
	}
	if !isPrefix(prefix, graftPath) {
		return false
	}
	rest := graftPath[len(prefix):]
	if len(rest) == 0 {
		return true
	}
	cur := obj
	for _, seg := range rest {
		mapped, ok := cur.(map[string]any)
		if !ok {
			return false
		}
		next, exists := mapped[seg]
		if !exists {
			return false
		}
		cur = next
	}
	return true
}

func (s *Session) applySpanGraftPolicy(r *rec) {
	if len(r.spanCalls) == 0 {
		return
	}
	live := r.engine.LiveValue()
	reported := false
	report := func() {
		if reported {
			return
		}
		reported = true
		s.soft("SEAT_SPAN_COVERS_GRAFT", "span did not replace an attached graft")
	}
	for i := range r.spanCalls {
		call := &r.spanCalls[i]
		container := jsonPathSegments(str(call.meta["path"]))
		if call.drop {
			s.dropCaptured(r, live, container, call.meta["json"], report)
		} else if !call.keep {
			s.shieldRemount(r, container, remountValue(call.ret), report)
		}
	}
}

func (s *Session) dropCaptured(r *rec, live any, container []string, payload any, report func()) {
	jsonMap, ok := payload.(map[string]any)
	if !ok {
		return
	}
	containerPath := append(append([]string(nil), r.path...), container...)
	if inside := s.graftCovering(containerPath); inside != nil && pathKey(inside.path) != pathKey(containerPath) {
		report()
		s.restoreGraftSnap(inside)
		return
	}
	if exact := s.graftExact(containerPath); exact != nil {
		report()
		s.restoreGraftSnap(exact)
		return
	}
	parent := live
	for _, seg := range container {
		obj, ok := parent.(map[string]any)
		if !ok {
			return
		}
		parent = obj[seg]
	}
	for key, child := range jsonMap {
		path := append(append([]string(nil), containerPath...), key)
		exact := s.graftExact(path)
		var deeper []*rec
		for _, graft := range s.attachedSeats() {
			if isPrefix(path, graft.path) {
				deeper = append(deeper, graft)
			}
		}
		if exact != nil || len(deeper) > 0 {
			report()
			if exact != nil {
				s.restoreGraftSnap(exact)
			}
			for _, graft := range deeper {
				s.restoreGraftSnap(graft)
			}
			if exact == nil {
				if _, ok := child.(map[string]any); ok {
					s.dropCaptured(r, live, append(append([]string(nil), container...), key), child, report)
				}
			}
			continue
		}
		if obj, ok := parent.(map[string]any); ok {
			delete(obj, key)
		}
	}
}

func (s *Session) shieldRemount(r *rec, container []string, obj any, report func()) {
	switch obj.(type) {
	case map[string]any, []any:
	default:
		return
	}
	for _, graft := range s.attachedSeats() {
		if !remountHits(r, container, obj, graft.path) {
			continue
		}
		report()
		s.restoreGraftSnap(graft)
	}
}

func addRegionKey(regions []*region, depth int, key string) {
	for i := len(regions) - 1; i >= 0; i-- {
		item := regions[i]
		if item.name == "" || item.depth != depth {
			continue
		}
		for _, existing := range item.keys {
			if existing == key {
				return
			}
		}
		item.keys = append(item.keys, key)
		return
	}
}

func applySpanLiveness(regions []*region, calls []spanCall) {
	for _, item := range regions {
		item.live = true
	}
	if len(calls) == 0 {
		return
	}
	callAt := 0
	var site *region
	for _, item := range regions {
		if !item.enclosed {
			site = item
			if callAt < len(calls) {
				item.span = &calls[callAt]
			}
			callAt++
		} else {
			item.enclosedBy = site
		}
		var call *spanCall
		if item.span != nil {
			call = item.span
		} else if item.enclosedBy != nil {
			call = item.enclosedBy.span
		}
		if call == nil {
			continue
		}
		if call.drop {
			item.live = false
		} else if !call.keep {
			item.live = item.span != nil && item.name != ""
			if item.span != nil {
				item.remount = remountValue(call.ret)
			}
		}
	}
}

func regionViewOf(r *rec, item *region) any {
	live := r.engine.LiveValue()
	container := item.container
	keys := item.keys
	switch remount := item.remount.(type) {
	case map[string]any:
		container = jsonPathSegments(str(item.span.meta["path"]))
		keys = keys[:0]
		for key := range remount {
			keys = append(keys, key)
		}
	case []any:
		container = jsonPathSegments(str(item.span.meta["path"]))
		return pointerView(live, container, nil)
	}
	return pointerView(live, container, keys)
}

func (s *Session) noteProjections(r *rec) {
	var regions []*region
	var stack []projFrame
	var keyStack []string
	depth := 0
	capture := -1
	for _, line := range lastPhaseLines(r.engine.Buffer()) {
		if capture >= 0 && endsCapture(line, depth, capture) {
			capture = -1
		}
		if strings.HasPrefix(line, "#") && !strings.HasPrefix(line, "#!") {
			enclosed := capture >= 0
			name := strings.TrimSpace(line[1:])
			parentPath := append([]string(nil), r.path...)
			for i := len(stack) - 1; i >= 0; i-- {
				if stack[i].depth < depth {
					parentPath = append([]string(nil), stack[i].path...)
					break
				}
			}
			path := append([]string(nil), parentPath...)
			if name != "" {
				path = append(path, name)
			}
			item := &region{
				name: name, depth: depth, path: path, live: true, enclosed: enclosed,
			}
			for _, key := range keyStack {
				if key != "" {
					item.container = append(item.container, key)
				}
			}
			if name != "" {
				item.id = "proj:" + r.id + ":" + pathKey(path)
			}
			regions = append(regions, item)
			if name != "" {
				stack = append(stack, projFrame{depth: depth, path: path, id: item.id})
			}
			if !enclosed {
				capture = depth
			}
			continue
		}
		if line == ">" || line == "-" {
			depth++
			keyStack = append(keyStack, "")
			continue
		}
		if strings.HasPrefix(line, ">") && strings.HasSuffix(line, "-") && len(line) > 2 {
			key := line[1 : len(line)-1]
			addRegionKey(regions, depth, key)
			depth++
			keyStack = append(keyStack, key)
			continue
		}
		if strings.HasPrefix(line, ">") && len(line) > 1 {
			key := line[1:]
			addRegionKey(regions, depth, key)
			depth++
			keyStack = append(keyStack, key)
			continue
		}
		if line == "<" || (strings.HasPrefix(line, "<") && len(line) > 1) {
			if depth > 0 {
				depth--
			}
			if len(keyStack) > 0 {
				keyStack = keyStack[:len(keyStack)-1]
			}
			for len(stack) > 0 && stack[len(stack)-1].depth > depth {
				stack = stack[:len(stack)-1]
			}
			continue
		}
		colon := strings.IndexByte(line, ':')
		if colon > 0 && !strings.HasPrefix(line, "!") && !strings.HasPrefix(line, "@") && !strings.HasPrefix(line, "=") && !strings.HasPrefix(line, "&") && !strings.HasPrefix(line, "?") {
			addRegionKey(regions, depth, line[:colon])
		}
	}
	applySpanLiveness(regions, r.spanCalls)
	seen := map[string]bool{}
	for _, item := range regions {
		if item.name == "" {
			s.soft("PROJECTION_NAME_EMPTY", "empty projection name")
			continue
		}
		if !item.live {
			continue
		}
		if seen[item.id] {
			s.soft("PROJECTION_NAME_DUP", "duplicate projection name")
			continue
		}
		seen[item.id] = true
		s.touchProjection(r, item)
	}
	for _, other := range append([]*rec(nil), s.order...) {
		if !other.projection || other.state == "absent" || other.ownerID != r.id || seen[other.id] {
			continue
		}
		other.state, other.reason, other.attached = "absent", "left", false
		s.clearMount(other)
		s.emit(other, "leave")
	}
}

func (s *Session) touchProjection(r *rec, item *region) {
	view := regionViewOf(r, item)
	s.applyMount(r, item, view)
	if existing := s.byID[item.id]; existing != nil {
		existing.ownerID = r.id
		existing.logSeq = r.logSeq
		existing.attached = true
		existing.regionView = view
		if existing.state == "absent" {
			existing.state, existing.reason = "partial", "projected"
			s.emit(existing, "enter")
		}
		return
	}
	parent := append([]string(nil), item.path[:len(item.path)-1]...)
	proj := s.makeEngine(item.path, &meta{
		id: item.id, parent: parent, role: "consumer",
		root: "object", mode: s.mode, quantum: s.quantumLines, projection: true,
	})
	proj.ownerID = r.id
	proj.regionView = view
	proj.state, proj.reason, proj.attached, proj.logSeq = "partial", "projected", true, r.logSeq
	s.emit(proj, "enter")
}

func lastPhaseLines(text string) []string {
	lines := strings.Split(text, "\n")
	lastDot, prevDot := -1, -1
	for i, line := range lines {
		line = strings.TrimRight(line, "\r")
		lines[i] = line
		if line != "." {
			continue
		}
		prevDot = lastDot
		lastDot = i
	}
	start := prevDot + 1
	end := len(lines)
	if lastDot >= 0 {
		end = lastDot
	}
	if start > end {
		return nil
	}
	return lines[start:end]
}

func (s *Session) pumpJoins() {
	for _, j := range s.joins {
		if j.status != "pending" {
			continue
		}
		snaps := []map[string]any{}
		ready := true
		for _, path := range j.paths {
			r := s.find(path, nil)
			if r == nil || r.logSeq < j.cut {
				ready = false
				break
			}
			var value any
			if r.emptyPhase {
				value = nil
			} else {
				value = r.engine.CommittedSnapshot()
				if value == nil {
					value = r.engine.LiveValue()
				}
				if value == nil {
					ready = false
					break
				}
			}
			snaps = append(snaps, map[string]any{"path": append([]string(nil), path...), "value": freeze(value)})
		}
		if ready {
			j.status = "satisfied"
			j.result = snaps
		}
	}
}

func (s *Session) failJoins(r *rec, code string) {
	for _, j := range s.joins {
		if j.status != "pending" {
			continue
		}
		for _, path := range j.paths {
			if pathKey(path) == pathKey(r.path) {
				j.status = "failed"
				j.code = code
			}
		}
	}
}

func (s *Session) schedule() {
	if s.seatsEnabled && !s.peerSlice {
		return
	}
	pending := func(r *rec) bool { return r.qAt < len(r.queue) }
	var ready []*rec
	for _, r := range s.order {
		if pending(r) && r.role != "consumer" {
			ready = append(ready, r)
		}
	}
	if len(ready) == 0 {
		return
	}
	if !s.seatsEnabled || s.mode == "split" || len(ready) == 1 {
		for _, r := range ready {
			for r.qAt < len(r.queue) {
				s.emitQueued(r, len(r.queue)-r.qAt)
			}
		}
		return
	}
	for guard := 0; guard < 100000; guard++ {
		anyLeft := false
		for _, r := range ready {
			if pending(r) {
				anyLeft = true
			}
		}
		if !anyLeft {
			return
		}
		for _, r := range ready {
			if !pending(r) {
				continue
			}
			if r.pausedOpen {
				peer := false
				for _, other := range ready {
					if other != r && pending(other) {
						peer = true
					}
				}
				if peer {
					frame, err := control.EncodeSliceFrame(map[string]any{
						"op": "yield", "sessionId": s.sessionID, "id": r.id,
					})
					if err == nil {
						s.outbound += frame
					}
					r.pausedOpen = false
					continue
				}
			}
			quantum := r.quantum
			if quantum == 0 {
				quantum = s.maxHoldLines
			}
			n := quantum
			if s.maxHoldLines < n {
				n = s.maxHoldLines
			}
			if len(r.queue)-r.qAt < n {
				n = len(r.queue) - r.qAt
			}
			s.emitQueued(r, n)
		}
	}
}

func (s *Session) emitQueued(r *rec, n int) {
	if n <= 0 {
		return
	}
	if !s.seatsEnabled {
		for i := 0; i < n && r.qAt < len(r.queue); i++ {
			s.outbound += r.queue[r.qAt] + "\n"
			r.qAt++
		}
		return
	}
	if !r.phaseSend {
		r.outSeq++
		frame, err := control.EncodeSliceFrame(map[string]any{
			"op": "seq", "sessionId": s.sessionID, "id": r.id, "seq": r.outSeq,
		})
		if err == nil {
			s.outbound += frame
		}
		r.phaseSend = true
	} else {
		frame, err := control.EncodeSliceFrame(map[string]any{
			"op": "open", "sessionId": s.sessionID, "id": r.id,
		})
		if err == nil {
			s.outbound += frame
		}
	}
	for i := 0; i < n && r.qAt < len(r.queue); i++ {
		line := r.queue[r.qAt]
		r.qAt++
		s.outbound += line + "\n"
		r.openWire += line + "\n"
		if line == "." {
			r.phaseSend = false
			r.logSeq = r.outSeq
			s.recordClosed(r)
			break
		}
	}
	if r.phaseSend && r.qAt < len(r.queue) {
		yield, err := control.EncodeSliceFrame(map[string]any{
			"op": "yield", "sessionId": s.sessionID, "id": r.id,
		})
		if err == nil {
			s.outbound += yield
		}
		r.pausedOpen = false
	} else {
		r.pausedOpen = r.phaseSend
	}
}

func (s *Session) leaveID(id string) {
	if r := s.byID[id]; r != nil {
		r.api.Leave()
		s.boundID = ""
	}
}

func (s *Session) abortID(id, code string) {
	if r := s.byID[id]; r != nil {
		r.api.Abort(code)
		s.boundID = ""
	}
}

func (s *Session) ack(body map[string]any) {
	r := s.byID[str(body["id"])]
	if r == nil {
		return
	}
	if n, ok := asInt(body["seq"]); ok && n > r.logSeq {
		s.soft("SLICE_ACK_AHEAD", "ack ahead")
	}
}

func (s *Session) resume(body map[string]any) {
	r := s.byID[str(body["id"])]
	parent := []string{}
	if body["parent"] != nil {
		parent = pathOf(body["parent"])
	}
	if r == nil {
		r = s.find(pathOf(body["path"]), parent)
	}
	if r == nil {
		s.soft("SLICE_NOT_FOUND", "resume target missing")
		return
	}
	n, ok := asInt(body["fromSeq"])
	if !ok || n < 0 {
		s.soft("SLICE_PAYLOAD", "bad resume")
		return
	}
	if n > r.logSeq {
		s.soft("SLICE_RESUME_FUTURE", "fromSeq is in the future")
		return
	}
	path := pathOf(body["path"])
	if pathKey(r.path) != pathKey(path) || pathKey(r.parent) != pathKey(parent) {
		s.soft("SLICE_RESUME_MISMATCH", "resume identity mismatch")
		return
	}
	if ep, epOK := asInt(body["epoch"]); epOK && ep != r.epoch {
		s.soft("SLICE_RESUME_MISMATCH", "resume identity mismatch")
		return
	}
	r.resumeFrom = &n
	r.transport = "up"
}

func (s *Session) snapshot(body map[string]any) {
	r := s.byID[str(body["id"])]
	if r == nil {
		s.soft("SLICE_NOT_FOUND", "snapshot target missing")
		return
	}
	seq, ok := asInt(body["seq"])
	_, hasTree := body["tree"]
	if !ok || r.resumeFrom == nil || seq != *r.resumeFrom || !hasTree {
		s.soft("SLICE_RESUME_MISMATCH", "snapshot seq does not match resume")
		return
	}
	if r.logSeq > 0 {
		return
	}
	if body["tree"] == nil {
		r.emptyPhase = true
		r.logSeq = seq
		r.phaseOpen = false
		return
	}
	wire, err := xaiop.Encode(body["tree"], xaiop.EncodeOptions{})
	if err != nil {
		s.soft("SLICE_PAYLOAD", "snapshot tree")
		return
	}
	if !strings.HasSuffix(wire, "\n") {
		wire += "\n"
	}
	_ = r.engine.Push(wire)
	if !strings.HasSuffix(wire, ".\n") {
		_ = r.engine.Push(".\n")
	}
	r.emptyPhase = false
	r.logSeq = seq
	r.phaseOpen = false
	if len(r.path) > 0 {
		s.refreshOne(r)
	}
}

func (s *Session) mountConflicts(path []string) bool {
	for _, mounted := range s.mounts {
		if pathsConflict(mounted, path) {
			return true
		}
	}
	return false
}

func (s *Session) applyMount(r *rec, item *region, view any) {
	wanted := false
	for _, mounted := range s.mounts {
		if pathKey(mounted) == pathKey(item.path) {
			wanted = true
		}
	}
	if !wanted {
		return
	}
	live, ok := r.engine.LiveValue().(map[string]any)
	if !ok || len(item.path) <= len(r.path) {
		return
	}
	plant(live, append([]string(nil), item.path[len(r.path):]...), view)
}

func (s *Session) clearMount(proj *rec) {
	wanted := false
	for _, mounted := range s.mounts {
		if pathKey(mounted) == pathKey(proj.path) {
			wanted = true
		}
	}
	if !wanted {
		return
	}
	owner := s.spine
	if proj.ownerID != "" {
		if found := s.byID[proj.ownerID]; found != nil {
			owner = found
		}
	}
	live, ok := owner.engine.LiveValue().(map[string]any)
	if !ok || len(proj.path) <= len(owner.path) {
		return
	}
	rel := proj.path[len(owner.path):]
	parent := live
	for _, key := range rel[:len(rel)-1] {
		next, ok := parent[key].(map[string]any)
		if !ok {
			return
		}
		parent = next
	}
	delete(parent, rel[len(rel)-1])
}

func (s *Session) conflicts(path, parent []string) bool {
	for _, r := range s.order {
		if r.projection || r.state == "absent" || len(r.path) == 0 || len(path) == 0 {
			continue
		}
		if pathKey(r.path) == pathKey(path) {
			return true
		}
		if isPrefix(r.path, path) && pathKey(parent) == pathKey(r.path) {
			continue
		}
		if isPrefix(path, r.path) && pathKey(r.parent) == pathKey(path) {
			continue
		}
		if pathsConflict(r.path, path) {
			return true
		}
	}
	return false
}

func (s *Session) cycle(path, parent []string) bool {
	if len(parent) == 0 {
		return false
	}
	seen := map[string]bool{pathKey(path): true}
	cur := parent
	for len(cur) > 0 {
		key := pathKey(cur)
		if seen[key] {
			return true
		}
		seen[key] = true
		r := s.seatByPath(cur)
		if r == nil {
			return false
		}
		cur = r.parent
	}
	return false
}

func (s *Session) find(path, parent []string) *rec {
	return s.byIdentity[identityKey(parent, path)]
}

func (s *Session) seatByPath(path []string) *rec {
	key := pathKey(path)
	for _, r := range s.order {
		if pathKey(r.path) == key {
			return r
		}
	}
	return nil
}

func (s *Session) abortBound(code string) {
	var r *rec
	if s.boundID != "" {
		r = s.byID[s.boundID]
	}
	s.boundID = ""
	s.expectSeq = nil
	if r != nil && r.state != "absent" {
		r.api.Abort(code)
	}
}

func (s *Session) soft(code, msg string) {
	if s.onSeatError != nil {
		s.onSeatError(&Error{Code: code, Msg: msg})
	}
}

func (s *Session) emit(r *rec, kind string) {
	ev := map[string]any{
		"type": kind, "sessionId": s.sessionID, "path": append([]string(nil), r.path...),
		"logSeq": r.logSeq, "state": r.state, "reason": r.reason, "provisional": false, "code": r.code,
	}
	if len(r.parent) == 0 {
		ev["parent"] = nil
	} else {
		ev["parent"] = append([]string(nil), r.parent...)
	}
	if kind == "phase" {
		ev["value"] = r.api.Value()
	}
	for _, fn := range s.listeners[kind] {
		fn(ev)
	}
}

func (s *Session) completeLines(text string) []string {
	src := s.lineCarry + text
	var lines []string
	i := 0
	for i < len(src) {
		n := strings.IndexByte(src[i:], '\n')
		r := strings.IndexByte(src[i:], '\r')
		cut := -1
		if n >= 0 && r >= 0 {
			if n < r {
				cut = i + n
			} else {
				cut = i + r
			}
		} else if n >= 0 {
			cut = i + n
		} else if r >= 0 {
			cut = i + r
		}
		if cut < 0 {
			s.lineCarry = src[i:]
			return lines
		}
		if src[cut] == '\r' && cut+1 >= len(src) {
			s.lineCarry = src[i:]
			return lines
		}
		end := cut
		if src[cut] == '\r' && src[cut+1] == '\n' {
			end = cut + 1
		}
		lines = append(lines, src[i:cut])
		i = end + 1
	}
	s.lineCarry = ""
	return lines
}

// Seat is one lane or projection.
type Seat struct {
	s   *Session
	rec *rec
}

func (seat *Seat) Path() []string    { return append([]string(nil), seat.rec.path...) }
func (seat *Seat) State() string     { return seat.rec.state }
func (seat *Seat) Transport() string { return seat.rec.transport }
func (seat *Seat) Reason() string    { return seat.rec.reason }
func (seat *Seat) LogSeq() int       { return seat.rec.logSeq }
func (seat *Seat) PhaseEvents() int   { return seat.rec.phaseEvents }
func (seat *Seat) Epoch() int        { return seat.rec.epoch }
func (seat *Seat) EscapePaths() []string {
	return append([]string(nil), seat.rec.lastEscapes...)
}
func (seat *Seat) Value() any {
	if seat.rec.emptyPhase {
		return nil
	}
	if seat.rec.projection {
		resolved := seat.rec.regionView
		if resolved == nil {
			resolved = map[string]any{}
		}
		if len(seat.rec.watches) > 0 {
			return filterWatched(resolved, seat.rec.watches)
		}
		return resolved
	}
	var resolved any
	if live := seat.rec.engine.LiveValue(); live != nil {
		resolved = live
	} else if committed := seat.rec.engine.CommittedSnapshot(); committed != nil {
		resolved = committed
	} else {
		resolved = seat.rec.engine.Snapshot()
	}
	if len(seat.rec.watches) > 0 {
		return filterWatched(resolved, seat.rec.watches)
	}
	return resolved
}

func (seat *Seat) Watch(path []string) *Seat {
	seat.rec.watches = append(seat.rec.watches, append([]string(nil), path...))
	seat.rec.engine.Watch(path)
	return seat
}

// RetainEvents keeps this lane's content-line log. The default drops it after each push.
func (seat *Seat) RetainEvents() *Seat {
	seat.rec.engine.RetainEvents()
	return seat
}

// Events is empty unless RetainEvents was called.
func (seat *Seat) Events() []string {
	return seat.rec.engine.Events()
}

// Write queues interior lines. takeOutbound schedules them.
func (seat *Seat) Write(text string) error {
	r := seat.rec
	if seat.s.closed || (r.state == "absent" && r.reason == "aborted") {
		return &Error{Code: "LANE_CLOSED", Msg: "lane is closed"}
	}
	if r.role == "consumer" {
		return &Error{Code: "SLICE_WRITE_REJECTED", Msg: "consumer cannot write"}
	}
	queueWrite(r, text)
	return nil
}

// WritePhase encodes one JSON phase onto the queue.
func (seat *Seat) WritePhase(value any) error {
	text, err := xaiop.Encode(value, xaiop.EncodeOptions{})
	if err != nil {
		return err
	}
	if !strings.HasSuffix(text, ".\n") && !strings.HasSuffix(text, ".") {
		if !strings.HasSuffix(text, "\n") {
			text += "\n"
		}
		text += ".\n"
	}
	return seat.Write(text)
}

// Leave ends the seat and fails joins that were still waiting on it.
func (seat *Seat) Leave() {
	seat.rec.state, seat.rec.reason = "absent", "left"
	seat.s.emit(seat.rec, "leave")
	seat.s.emit(seat.rec, "state")
	seat.s.failJoins(seat.rec, "JOIN_SEAT_LEFT")
}

// Abort drops the open phase and fails waiting joins.
func (seat *Seat) Abort(code string) {
	if code == "" {
		code = "aborted"
	}
	seat.rec.openWire = ""
	seat.rec.phaseSend = false
	seat.rec.queue = nil
	seat.rec.qAt = 0
	seat.rec.state, seat.rec.reason, seat.rec.code = "absent", "aborted", code
	seat.s.emit(seat.rec, "abort")
	seat.s.emit(seat.rec, "state")
	seat.s.failJoins(seat.rec, "JOIN_SEAT_ABORTED")
}

// TreeLimit sets this seat's tree ceiling.
func (seat *Seat) TreeLimit(n int) { seat.rec.engine.TreeLimit(n) }

// Budget sets this seat engine's receive-buffer notice. It does not arm the socket budget.
func (seat *Seat) Budget(n int) { seat.rec.engine.Budget(n) }

// BufferLength is this seat engine's receive-buffer length.
func (seat *Seat) BufferLength() int { return seat.rec.engine.BufferStats().Length }

// OnBudget receives that seat engine's buffer notice.
func (seat *Seat) OnBudget(fn func(stream.BufferStats)) { seat.rec.engine.OnBudget(fn) }

// OnLimit registers the ceiling notice. Its result is ignored by the engine.
func (seat *Seat) OnLimit(fn func(map[string]any)) { seat.rec.engine.OnLimit(fn) }

// Compact drops this seat's committed wire prefix. logSeq and the live tree stay.
func (seat *Seat) Compact(dropHistory bool) (stream.CompactResult, error) {
	return seat.rec.engine.CompactCommitted(dropHistory)
}

// Join is a latched cut across named seats.
type Join struct{ job *job }

func (j *Join) Status() string           { return j.job.status }
func (j *Join) Code() string             { return j.job.code }
func (j *Join) Result() []map[string]any { return j.job.result }

type projFrame struct {
	depth int
	path  []string
	id    string
}

type rec struct {
	id           string
	path         []string
	parent       []string
	role         string
	root         string
	token        string
	mode         string
	quantum      int
	mount        bool
	projection   bool
	state        string
	reason       string
	transport    string
	logSeq       int
	phaseEvents  int
	attached     bool
	phaseOpen    bool
	epoch        int
	code         string
	parentAbsent bool
	ownerID      string
	writeCarry   string
	watches      [][]string
	shellNode    any
	shell        map[string]any
	adopted      any
	emptyPhase   bool
	held         any
	lifted       bool
	resumeFrom   *int
	queue        []string
	qAt          int
	outSeq       int
	phaseSend    bool
	pausedOpen   bool
	openWire     string
	api          *Seat
	engine       *stream.DotCheckpointEngine
	spanCalls    []spanCall
	hasSpan      bool
	lastEscapes  []string
	regionView   any
	spanNode     any
	spanSnap     any
}

type job struct {
	paths   [][]string
	cut     int
	require bool
	status  string
	code    string
	result  []map[string]any
}

type meta struct {
	id         string
	parent     []string
	role       string
	root       string
	token      string
	mode       string
	quantum    int
	mount      bool
	projection bool
	spans      []xaiop.AnnotationSpanHandler
}

type spanCall struct {
	ret  any
	drop bool
	keep bool
	meta map[string]any
}

type region struct {
	name       string
	depth      int
	path       []string
	container  []string
	keys       []string
	id         string
	live       bool
	enclosed   bool
	enclosedBy *region
	span       *spanCall
	remount    any
}

func pathsConflict(a, b []string) bool {
	if len(a) == 0 || len(b) == 0 {
		return false
	}
	return isPrefix(a, b) || isPrefix(b, a)
}

func watchCovers(watches [][]string, path []string) bool {
	if len(watches) == 0 {
		return true
	}
	for _, watch := range watches {
		if isPrefix(watch, path) || isPrefix(path, watch) {
			return true
		}
	}
	return false
}

func filterWatched(value any, watches [][]string) any {
	obj, ok := value.(map[string]any)
	if !ok || len(watches) == 0 {
		return value
	}
	out := map[string]any{}
	for key, child := range obj {
		var nested [][]string
		keep, whole := false, false
		for _, watch := range watches {
			if len(watch) == 0 || watch[0] != key {
				continue
			}
			keep = true
			if len(watch) == 1 {
				whole = true
			} else {
				nested = append(nested, watch[1:])
			}
		}
		if !keep {
			continue
		}
		if whole {
			out[key] = child
		} else {
			out[key] = filterWatched(child, nested)
		}
	}
	return out
}

func isPrefix(a, b []string) bool {
	if len(a) > len(b) {
		return false
	}
	for i := range a {
		if a[i] != b[i] {
			return false
		}
	}
	return true
}

func pathKey(path []string) string {
	raw, _ := json.Marshal(path)
	if path == nil {
		return "[]"
	}
	return string(raw)
}

func identityKey(parent, path []string) string {
	if parent == nil {
		parent = []string{}
	}
	if path == nil {
		path = []string{}
	}
	return pathKey(parent) + "|" + pathKey(path)
}

func dig(value any, path []string) any {
	cur := value
	for _, seg := range path {
		m, ok := cur.(map[string]any)
		if !ok {
			return nil
		}
		cur = m[seg]
	}
	return cur
}

func plant(root map[string]any, path []string, node any) {
	if len(path) == 0 {
		return
	}
	cur := root
	for i := 0; i < len(path)-1; i++ {
		next, ok := cur[path[i]].(map[string]any)
		if !ok {
			next = map[string]any{}
			cur[path[i]] = next
		}
		cur = next
	}
	cur[path[len(path)-1]] = node
}

func pathOf(value any) []string {
	switch v := value.(type) {
	case []string:
		return append([]string(nil), v...)
	case []any:
		out := make([]string, 0, len(v))
		for _, item := range v {
			out = append(out, str(item))
		}
		return out
	default:
		return nil
	}
}

func asMap(body any) map[string]any {
	if m, ok := body.(map[string]any); ok {
		return m
	}
	return map[string]any{}
}

func asInt(value any) (int, bool) {
	switch v := value.(type) {
	case int:
		return v, true
	case int64:
		return int(v), true
	case float64:
		if v == float64(int(v)) {
			return int(v), true
		}
	case json.Number:
		n, err := v.Int64()
		if err == nil {
			return int(n), true
		}
	}
	return 0, false
}

func str(value any) string {
	if s, ok := value.(string); ok {
		return s
	}
	return ""
}

func freeze(value any) any {
	raw, err := json.Marshal(value)
	if err != nil {
		return value
	}
	var out any
	if json.Unmarshal(raw, &out) != nil {
		return value
	}
	return out
}

func queueWrite(r *rec, text string) {
	src := r.writeCarry + text
	r.writeCarry = ""
	if strings.HasSuffix(src, "\r") && !strings.HasSuffix(src, "\r\n") {
		nl := strings.LastIndex(src, "\n")
		cr := strings.LastIndex(src[:len(src)-1], "\r")
		cut := nl
		if cr > cut {
			cut = cr
		}
		if cut < 0 {
			r.writeCarry = src
			return
		}
		r.writeCarry = src[cut+1:]
		src = src[:cut+1]
	}
	if src != "" && !strings.HasSuffix(src, "\n") {
		cut := strings.LastIndexAny(src, "\n\r")
		if cut < 0 {
			r.writeCarry = src
			return
		}
		r.writeCarry = src[cut+1:]
		src = src[:cut+1]
	}
	for _, line := range splitLines(src) {
		if line == "" {
			continue
		}
		r.queue = append(r.queue, line)
	}
}

func splitLines(text string) []string {
	text = strings.ReplaceAll(text, "\r\n", "\n")
	text = strings.ReplaceAll(text, "\r", "\n")
	return strings.Split(text, "\n")
}

func itoa(n int) string {
	if n == 0 {
		return "0"
	}
	var b [16]byte
	i := len(b)
	for n > 0 {
		i--
		b[i] = byte('0' + n%10)
		n /= 10
	}
	return string(b[i:])
}
