package stream

import (
	"fmt"
	"strings"

	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop"
	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/compat"
)

// Hooks configures DotCheckpointEngine (Node/Python checkpoint hooks).
type Hooks struct {
	OnChunk  func(diff any, meta map[string]any)
	OnError  func(err error)
	OnCommit func(snapshot any)

	// MergeChunkWindow batches all complete '.' in one buffer window (default true).
	MergeChunkWindow *bool
	// EmitDiff controls Diff construction (default true).
	EmitDiff *bool
	// Cover enables & tombstone Diff mode (default false).
	Cover bool
	// StreamProcessing scans on push (default true); false defers to Finish.
	StreamProcessing *bool

	Compat     any
	SymbolKeys bool

	HistorySnapshot   bool
	HistoryRealtime   bool
	RetainWireHistory *bool
	// PhaseSeq allocates monotonic phase seq in onChunk meta (default true).
	PhaseSeq *bool

	// LineIntercept rewrites/filters logical lines before phase accumulation.
	LineIntercept []xaiop.LineInterceptor
	// AnnotationSpan remounts # annotation captures before Diff.
	AnnotationSpan []xaiop.AnnotationSpanHandler

	// Budget is the receive-buffer length that notifies OnBudget once per crossing.
	// Zero or negative turns the notice off.
	Budget   int
	OnBudget func(BufferStats)

	// LineLimit is the open content length that notifies OnLimit once per crossing.
	LineLimit int
	// TreeLimit is the fed-tree length that notifies OnLimit once per crossing.
	TreeLimit int
	OnLimit   func(map[string]any)
}

func boolOr(p *bool, def bool) bool {
	if p == nil {
		return def
	}
	return *p
}

// BufferStats reports receive-buffer sizes without reading the full wire string.
type BufferStats struct {
	Length       int
	CommittedAt  int
	PendingBytes int
	OpenPhase    bool
}

// CompactResult is the result of CompactCommitted.
type CompactResult struct {
	DiscardedBytes int
	Length         int
}

type closedPhase struct {
	start int
	end   int
	lines []string
}

type diffBuild struct {
	diff      any
	committed any
	fromLive  bool
}

// DotCheckpointEngine is the '.' phase stream parser (PROT-HIER / PROT-BOUND).
type DotCheckpointEngine struct {
	hooks            Hooks
	streamProcessing bool
	emitDiff         bool
	mergeChunkWindow bool
	cover            bool
	phaseSeqEnabled  bool

	// buf holds ingested wire bytes. Append is amortized O(1) per byte
	// (the former `buffer += chunk` string concat was O(n²)).
	buf              []byte
	segmentStart     int
	scanAt           int
	sawDot           bool
	latestSnapshot   any
	hasLatest        bool
	committedAt      int
	committedSnap    any
	commitFromLive   bool
	closed           bool
	live             *xaiop.LiveParser
	phaseLines       []string
	watches          [][]string
	watchStack       []string
	watchOmit        int
	retainEvents     bool
	events           []string

	history *ParseHistory

	phaseSeq        int
	pendingSeqs     []int
	logSeqQueue     []int
	pendingLogSeqs  []int

	lineInterceptors       []xaiop.LineInterceptor
	annotationSpanHandlers []xaiop.AnnotationSpanHandler
	typeCheckEscapePaths   []string

	budgetLimit int
	budgetHooks []func(BufferStats)
	budgetArmed bool
	inBudget    bool

	openLineLen    int
	openStarted    bool
	openStructural bool
	openValue      bool
	treeLen        int
	lineLimit      int
	treeLimit      int
	limitHooks     []func(map[string]any)
	lineArmed      bool
	treeArmed      bool
	inLimit        bool
	noticePaths    [][]any
}

// NewDotCheckpointEngine creates a checkpoint engine from hooks.
func NewDotCheckpointEngine(hooks Hooks) *DotCheckpointEngine {
	e := &DotCheckpointEngine{
		hooks:            hooks,
		streamProcessing: boolOr(hooks.StreamProcessing, true),
		emitDiff:         boolOr(hooks.EmitDiff, true),
		mergeChunkWindow: boolOr(hooks.MergeChunkWindow, true),
		cover:            hooks.Cover,
		phaseSeqEnabled:  boolOr(hooks.PhaseSeq, true),
	}
	snap := hooks.HistorySnapshot
	live := hooks.HistoryRealtime
	if snap || live {
		e.history = NewParseHistory(snap, live, boolOr(hooks.RetainWireHistory, true), hooks.Compat)
	}
	for _, fn := range hooks.LineIntercept {
		if fn != nil {
			e.lineInterceptors = append(e.lineInterceptors, fn)
		}
	}
	for _, fn := range hooks.AnnotationSpan {
		if fn != nil {
			e.annotationSpanHandlers = append(e.annotationSpanHandlers, fn)
		}
	}
	if hooks.Budget > 0 {
		e.budgetLimit = hooks.Budget
	}
	e.budgetArmed = true
	if hooks.OnBudget != nil {
		e.budgetHooks = append(e.budgetHooks, hooks.OnBudget)
	}
	if hooks.LineLimit > 0 {
		e.lineLimit = hooks.LineLimit
	}
	if hooks.TreeLimit > 0 {
		e.treeLimit = hooks.TreeLimit
	}
	e.lineArmed = true
	e.treeArmed = true
	if hooks.OnLimit != nil {
		e.limitHooks = append(e.limitHooks, hooks.OnLimit)
	}
	return e
}

// OnLineIntercept appends a line interceptor.
func (e *DotCheckpointEngine) OnLineIntercept(fn xaiop.LineInterceptor) *DotCheckpointEngine {
	if fn != nil {
		e.lineInterceptors = append(e.lineInterceptors, fn)
	}
	return e
}

// ClearLineIntercepts clears interceptors.
func (e *DotCheckpointEngine) ClearLineIntercepts() *DotCheckpointEngine {
	e.lineInterceptors = nil
	return e
}

// LineInterceptCount returns interceptor count.
func (e *DotCheckpointEngine) LineInterceptCount() int { return len(e.lineInterceptors) }

// OnAnnotationSpan appends an annotation-span handler.
func (e *DotCheckpointEngine) OnAnnotationSpan(fn xaiop.AnnotationSpanHandler) *DotCheckpointEngine {
	if fn != nil {
		e.annotationSpanHandlers = append(e.annotationSpanHandlers, fn)
	}
	return e
}

// ClearAnnotationSpans clears annotation-span handlers.
func (e *DotCheckpointEngine) ClearAnnotationSpans() *DotCheckpointEngine {
	e.annotationSpanHandlers = nil
	return e
}

// AnnotationSpanCount returns annotation-span handler count.
func (e *DotCheckpointEngine) AnnotationSpanCount() int { return len(e.annotationSpanHandlers) }

// TypeCheckEscapePaths returns paths escaped by the last annotation-span pass.
func (e *DotCheckpointEngine) TypeCheckEscapePaths() []string {
	return append([]string(nil), e.typeCheckEscapePaths...)
}

// Buffer returns everything ingested so far.
func (e *DotCheckpointEngine) Buffer() string { return string(e.buf) }

// Snapshot returns the latest full-document snapshot (set at Finish).
func (e *DotCheckpointEngine) Snapshot() any {
	if !e.hasLatest {
		return nil
	}
	return e.latestSnapshot
}

// LiveValue returns the live tree without cloning. Seat grafts share this object.
func (e *DotCheckpointEngine) LiveValue() any {
	if e.live == nil {
		return nil
	}
	v, err := e.live.Value()
	if err != nil {
		return nil
	}
	return v
}

// CommittedAt returns bytes of buffer covered by completed phases.
func (e *DotCheckpointEngine) CommittedAt() int { return e.committedAt }

// PhaseSeq returns the highest completed phase seq (0 = none).
func (e *DotCheckpointEngine) PhaseSeq() int { return e.phaseSeq }

// MergeChunkWindow reports whether window batching is on.
func (e *DotCheckpointEngine) MergeChunkWindow() bool { return e.mergeChunkWindow }

// StreamProcessing reports whether push scans immediately.
func (e *DotCheckpointEngine) StreamProcessing() bool { return e.streamProcessing }

// History returns opt-in parse history (nil when both modes are off).
func (e *DotCheckpointEngine) History() *ParseHistory { return e.history }

// BufferStats returns receive-buffer sizes.
// Budget sets the receive-buffer length that notifies OnBudget once per crossing.
func (e *DotCheckpointEngine) Budget(limit int) {
	if limit > 0 {
		e.budgetLimit = limit
	} else {
		e.budgetLimit = 0
	}
	e.noteBudget()
}

// OnBudget registers a watermark notice. The return value is ignored.
func (e *DotCheckpointEngine) OnBudget(fn func(BufferStats)) {
	if fn == nil {
		return
	}
	e.budgetHooks = append(e.budgetHooks, fn)
	e.noteBudget()
}

// ClearBudget turns the watermark off and drops registered hooks.
func (e *DotCheckpointEngine) ClearBudget() {
	e.budgetLimit = 0
	e.budgetHooks = nil
	e.budgetArmed = true
}

// LineLimit sets the open content length that notifies OnLimit once per crossing.
func (e *DotCheckpointEngine) LineLimit(limit int) {
	if limit > 0 {
		e.lineLimit = limit
	} else {
		e.lineLimit = 0
	}
	e.noteLimit("line")
}

// TreeLimit sets the fed-tree length that notifies OnLimit once per crossing.
func (e *DotCheckpointEngine) TreeLimit(limit int) {
	if limit > 0 {
		e.treeLimit = limit
	} else {
		e.treeLimit = 0
	}
	e.noteLimit("tree")
}

// OnLimit registers a line or tree ceiling notice.
func (e *DotCheckpointEngine) OnLimit(fn func(map[string]any)) {
	if fn == nil {
		return
	}
	e.limitHooks = append(e.limitHooks, fn)
	e.noteLimit("line")
	e.noteLimit("tree")
}

// ClearLimit turns both ceilings off.
func (e *DotCheckpointEngine) ClearLimit() {
	e.lineLimit = 0
	e.treeLimit = 0
	e.limitHooks = nil
	e.lineArmed = true
	e.treeArmed = true
}

func (e *DotCheckpointEngine) noteBudget() {
	if e.inBudget || e.budgetLimit <= 0 || len(e.budgetHooks) == 0 {
		return
	}
	stats := e.BufferStats()
	if stats.Length < e.budgetLimit {
		e.budgetArmed = true
		return
	}
	if !e.budgetArmed {
		return
	}
	e.budgetArmed = false
	e.inBudget = true
	defer func() {
		e.inBudget = false
		if e.BufferStats().Length < e.budgetLimit {
			e.budgetArmed = true
		}
	}()
	hooks := append([]func(BufferStats){}, e.budgetHooks...)
	for _, fn := range hooks {
		fn(stats)
	}
}

func (e *DotCheckpointEngine) BufferStats() BufferStats {
	length := len(e.buf)
	return BufferStats{
		Length:       length,
		CommittedAt:  e.committedAt,
		PendingBytes: maxInt(0, length-e.committedAt),
		OpenPhase:    e.segmentStart < length,
	}
}

// CommittedSnapshot returns the materialized parse of buffer[0..committedAt).
func (e *DotCheckpointEngine) CommittedSnapshot() any {
	if e.commitFromLive && e.live != nil {
		e.committedSnap = e.materializeLive()
		e.commitFromLive = false
	}
	return e.committedSnap
}

// HistoryInfo returns a history summary (empty shape when history is off).
func (e *DotCheckpointEngine) HistoryInfo() HistoryInfo {
	if e.history != nil {
		return e.history.Info()
	}
	return HistoryInfo{LiveCursor: -1}
}

// CompactCommitted discards committed wire buffer[0..committedAt).
func (e *DotCheckpointEngine) CompactCommitted(dropHistory bool) (CompactResult, error) {
	if e.closed {
		return CompactResult{}, fmt.Errorf("compactCommitted: checkpoint engine is closed")
	}
	if e.history != nil {
		if e.history.RealtimeEnabled() && e.history.RetainWireEnabled() && !dropHistory {
			return CompactResult{}, fmt.Errorf(
				"compactCommitted conflicts with historyRealtime + retainWireHistory; pass dropHistory: true or disable retainWireHistory")
		}
		if e.history.Length() > 0 && !dropHistory {
			return CompactResult{}, fmt.Errorf(
				"compactCommitted invalidates history buffer indices; pass dropHistory: true")
		}
		if dropHistory {
			e.history.Clear()
		}
	}
	cut := e.committedAt
	if cut <= 0 {
		return e.afterCompact(CompactResult{DiscardedBytes: 0, Length: len(e.buf)}), nil
	}
	if cut > len(e.buf) {
		discarded := len(e.buf)
		e.buf = e.buf[:0]
		e.committedAt = 0
		e.segmentStart = 0
		e.scanAt = 0
		e.phaseLines = nil
		return e.afterCompact(CompactResult{DiscardedBytes: discarded, Length: 0}), nil
	}
	// Drop committed prefix without copying the tail (slice forward).
	e.buf = e.buf[cut:]
	e.committedAt = 0
	e.segmentStart = maxInt(0, e.segmentStart-cut)
	e.scanAt = maxInt(0, e.scanAt-cut)
	return e.afterCompact(CompactResult{DiscardedBytes: cut, Length: len(e.buf)}), nil
}

func (e *DotCheckpointEngine) afterCompact(result CompactResult) CompactResult {
	e.noteBudget()
	return result
}

// JumpTo realtime-jumps the live head forward to history index.
func (e *DotCheckpointEngine) JumpTo(index int) (*JumpResult, error) {
	if e.history == nil || !e.history.RealtimeEnabled() {
		return nil, fmt.Errorf("jumpTo requires historyRealtime")
	}
	result, err := e.history.JumpTo(index)
	if err != nil {
		return nil, err
	}
	e.rebuildFromHistoryJump(result)
	return result, nil
}

// NoteLogSeq queues a session-log seq for the next physical phase unit(s).
func (e *DotCheckpointEngine) NoteLogSeq(seq int) error {
	if seq < 1 {
		return fmt.Errorf("noteLogSeq requires seq >= 1")
	}
	e.logSeqQueue = append(e.logSeqQueue, seq)
	return nil
}

// appendBuffer grows the wire buffer (amortized O(1) per byte).
func (e *DotCheckpointEngine) appendBuffer(chunk string) {
	e.buf = append(e.buf, chunk...)
}

// setBuffer replaces the buffer contents (compaction / history rebuild).
func (e *DotCheckpointEngine) setBuffer(s string) {
	e.buf = append(e.buf[:0], s...)
}

// Push synchronously ingests a wire chunk.
func (e *DotCheckpointEngine) Push(chunk string) error {
	if e.closed {
		return fmt.Errorf("checkpoint engine is closed")
	}
	if chunk == "" {
		return nil
	}
	e.appendBuffer(chunk)
	e.observeOpenLine(chunk)
	if e.streamProcessing {
		e.scanDots(false)
	}
	e.noteBudget()
	if !e.retainEvents && len(e.events) > 0 {
		e.events = nil
	}
	return nil
}

// Finish scans remaining dots, flushes the tail, and sets Snapshot.
func (e *DotCheckpointEngine) Finish() {
	if e.closed {
		return
	}
	e.finishBody()
}

func (e *DotCheckpointEngine) finishBody() {
	e.closed = true
	if !e.streamProcessing {
		value := e.parseOwned(string(e.buf))
		e.storeCommit(len(e.buf), value, false)
		e.allocPhaseSeq()
		e.emitChunk(value)
		e.latestSnapshot = value
		e.hasLatest = true
		e.segmentStart = len(e.buf)
		e.scanAt = len(e.buf)
		e.phaseLines = nil
		e.noteBudget()
		return
	}
	e.scanDots(true)
	e.flushTail()
	if e.committedAt == len(e.buf) {
		e.latestSnapshot = e.CommittedSnapshot()
		e.hasLatest = true
	} else {
		e.latestSnapshot = e.parseOwned(string(e.buf))
		e.storeCommit(len(e.buf), e.latestSnapshot, false)
		e.hasLatest = true
	}
	e.noteBudget()
}

func (e *DotCheckpointEngine) scanDots(atEOF bool) {
	if e.mergeChunkWindow {
		e.scanDotsMerged(atEOF)
		return
	}
	for e.scanAt < len(e.buf) {
		line, end, consumedNL, ok := readLineAtBytes(e.buf, e.scanAt, atEOF)
		if !ok {
			break
		}
		e.scanAt = end
		accepted, kept := e.acceptLine(line)
		if !kept {
			if !consumedNL && atEOF {
				break
			}
			continue
		}
		e.phaseLines = append(e.phaseLines, accepted)
		if accepted == "." {
			e.emitPhase(end)
		}
		if !consumedNL && atEOF {
			break
		}
	}
}

func (e *DotCheckpointEngine) scanDotsMerged(atEOF bool) {
	var closed []closedPhase
	for e.scanAt < len(e.buf) {
		line, end, consumedNL, ok := readLineAtBytes(e.buf, e.scanAt, atEOF)
		if !ok {
			break
		}
		e.scanAt = end
		accepted, kept := e.acceptLine(line)
		if !kept {
			if !consumedNL && atEOF {
				break
			}
			continue
		}
		e.phaseLines = append(e.phaseLines, accepted)
		if accepted == "." {
			// Take ownership of the closed phase's lines (no per-Push copy).
			closed = append(closed, closedPhase{
				start: e.segmentStart,
				end:   end,
				lines: e.phaseLines,
			})
			e.phaseLines = nil
			e.segmentStart = end
		}
		if !consumedNL && atEOF {
			break
		}
	}
	if len(closed) == 0 {
		return
	}
	e.emitClosedWindow(closed)
}

func (e *DotCheckpointEngine) emitClosedWindow(closed []closedPhase) {
	lastEnd := closed[len(closed)-1].end
	if e.cover {
		for _, phase := range closed {
			e.emitCoverPhase(phase.lines, phase.start, phase.end, false)
		}
		e.segmentStart = lastEnd
		return
	}

	for range closed {
		e.allocPhaseSeq()
	}

	if e.history != nil {
		for i := range closed {
			phase := &closed[i]
			phase.lines = e.applyAnnotationSpans(phase.lines)
			var before any
			if e.history.Length() > 0 {
				before, _ = e.history.PeekAfter(e.history.Length() - 1)
			} else {
				before = e.peekCommit()
			}
			raw := e.phaseWire(phase.lines, phase.start, phase.end)
			hadPriorDot := e.sawDot
			e.feedLiveLines(phase.lines)
			e.sawDot = hadPriorDot
			built := e.buildDiff(raw)
			e.sawDot = true
			e.storeCommit(phase.end, built.committed, built.fromLive)
			after := e.peekCommit()
			e.history.RecordOwned(HistoryEntry{
				Kind:        HistoryKindDot,
				BufferStart: phase.start,
				BufferEnd:   phase.end,
				Wire:        raw,
				HasWire:     true,
				Before:      before,
				After:       after,
				Diff:        built.diff,
			})
		}
		e.segmentStart = lastEnd
		if !e.emitDiff {
			e.emitChunk(nil)
			return
		}
		if len(closed) == 1 {
			diff, _ := e.history.PeekDiff(e.history.Length() - 1)
			e.emitChunk(diff)
			return
		}
		if e.hooks.OnChunk == nil {
			e.emitChunk(nil) // no consumer: skip the snapshot clone
		} else {
			e.emitChunk(xaiop.CloneJSON(e.peekCommit()))
		}
		return
	}

	allLines := make([]string, 0)
	applied := make([][]string, len(closed))
	for i, phase := range closed {
		lines := e.applyAnnotationSpans(phase.lines)
		applied[i] = lines
		closed[i].lines = lines
		allLines = append(allLines, lines...)
	}
	sawDotBefore := e.sawDot
	e.feedLiveLines(allLines)
	e.sawDot = true
	e.segmentStart = lastEnd

	if !e.emitDiff {
		e.storeCommit(lastEnd, nil, true)
		e.emitChunk(nil)
		return
	}
	if len(closed) == 1 {
		raw := e.phaseWire(applied[0], closed[0].start, closed[0].end)
		e.sawDot = sawDotBefore
		built := e.buildDiff(raw)
		e.sawDot = true
		e.storeCommit(lastEnd, built.committed, built.fromLive)
		e.emitChunk(built.diff)
		return
	}
	e.storeCommit(lastEnd, nil, true)
	if e.hooks.OnChunk == nil {
		e.emitChunk(nil) // no consumer: skip the snapshot materialize
	} else {
		e.emitChunk(e.materializeLive())
	}
}

func (e *DotCheckpointEngine) emitPhase(end int) {
	start := e.segmentStart
	// Take ownership of the closed phase's lines instead of copying them.
	taken := e.phaseLines
	e.phaseLines = nil
	lines := e.applyAnnotationSpans(taken)
	raw := e.phaseWire(lines, start, end)
	if e.cover {
		e.emitCoverPhase(lines, start, end, false)
		e.segmentStart = end
		return
	}
	e.allocPhaseSeq()
	var before any
	if e.history != nil {
		if e.history.Length() > 0 {
			before, _ = e.history.PeekAfter(e.history.Length() - 1)
		} else {
			before = e.peekCommit()
		}
	}
	e.feedLiveLines(lines)
	built := e.buildDiff(raw)
	e.sawDot = true
	e.segmentStart = end
	e.storeCommit(end, built.committed, built.fromLive)
	if e.history != nil {
		e.history.RecordOwned(HistoryEntry{
			Kind:        HistoryKindDot,
			BufferStart: start,
			BufferEnd:   end,
			Wire:        raw,
			HasWire:     true,
			Before:      before,
			After:       e.peekCommit(),
			Diff:        built.diff,
		})
	}
	e.emitChunk(built.diff)
}

func (e *DotCheckpointEngine) flushTail() {
	if e.segmentStart < len(e.buf) {
		start := e.segmentStart
		taken := e.phaseLines
		e.phaseLines = nil
		lines := e.applyAnnotationSpans(taken)
		raw := e.phaseWire(lines, start, len(e.buf))
		if e.cover {
			e.emitCoverPhase(lines, start, len(e.buf), true)
			e.segmentStart = len(e.buf)
			return
		}
		e.allocPhaseSeq()
		var before any
		if e.history != nil {
			if e.history.Length() > 0 {
				before, _ = e.history.PeekAfter(e.history.Length() - 1)
			} else {
				before = e.peekCommit()
			}
		}
		e.feedLiveLines(lines)
		var built diffBuild
		if !e.sawDot {
			if !e.emitDiff || IsEmptyPhaseWire(raw) {
				built = diffBuild{diff: nil, committed: nil, fromLive: true}
			} else {
				built = diffBuild{diff: e.materializeLive(), committed: nil, fromLive: true}
			}
		} else {
			built = e.buildDiff(raw)
		}
		e.segmentStart = len(e.buf)
		e.storeCommit(len(e.buf), built.committed, built.fromLive)
		if e.history != nil {
			e.history.RecordOwned(HistoryEntry{
				Kind:        HistoryKindTail,
				BufferStart: start,
				BufferEnd:   len(e.buf),
				Wire:        raw,
				HasWire:     true,
				Before:      before,
				After:       e.peekCommit(),
				Diff:        built.diff,
			})
		}
		e.emitChunk(built.diff)
		return
	}
	if !e.sawDot && len(e.buf) == 0 {
		e.phaseLines = nil
		e.storeCommit(0, nil, false)
		e.emitChunk(nil)
	}
}

func (e *DotCheckpointEngine) emitCoverPhase(lines []string, bufferStart, bufferEnd int, isTail bool) {
	lines = e.applyAnnotationSpans(lines)
	trailingDot := len(lines) > 0 && lines[len(lines)-1] == "."
	bodyLen := len(lines)
	if trailingDot {
		bodyLen--
	}
	pendingRestore := []string(nil)
	i := 0
	anyEmitted := false
	for i < bodyLen {
		j := i
		for j < bodyLen && !IsAmpLine(lines[j]) {
			j++
		}
		if j < bodyLen {
			prefix := append(append([]string(nil), pendingRestore...), lines[i:j]...)
			pendingRestore = nil
			e.ensureLive()
			if len(prefix) > 0 {
				e.feedLiveLines(prefix)
			}
			restore, _ := e.live.CursorRestoreLines()
			if len(prefix) > 0 {
				e.feedLiveLines([]string{"."})
				wireLines := append(append([]string(nil), prefix...), ".")
				e.emitCoverChunk(wireLines, nil, bufferStart, bufferEnd, HistoryKindDot, false)
				anyEmitted = true
			}
			k := j
			for k < bodyLen && IsAmpLine(lines[k]) {
				k++
			}
			amps := lines[j:k]
			e.feedLiveLines(amps)
			tombstone := BuildDeleteTombstone(amps)
			e.feedLiveLines([]string{"."})
			ampWire := append(append([]string(nil), amps...), ".")
			e.emitCoverChunk(ampWire, tombstone, bufferStart, bufferEnd, HistoryKindDot, false)
			anyEmitted = true
			pendingRestore = append([]string(nil), restore...)
			i = k
			continue
		}
		restBody := append(append([]string(nil), pendingRestore...), lines[i:bodyLen]...)
		pendingRestore = nil
		if len(restBody) > 0 {
			e.feedLiveLines(restBody)
		}
		if trailingDot {
			e.feedLiveLines([]string{"."})
			wireLines := append(append([]string(nil), restBody...), ".")
			if len(wireLines) == 0 {
				wireLines = []string{"."}
			}
			e.emitCoverChunk(wireLines, nil, bufferStart, bufferEnd, HistoryKindDot, false)
			anyEmitted = true
		} else if len(restBody) > 0 {
			committed := e.materializeLive()
			e.storeCommit(bufferEnd, committed, false)
			kind := HistoryKindDot
			if isTail {
				kind = HistoryKindTail
			}
			e.emitCoverChunk(restBody, nil, bufferStart, bufferEnd, kind, true)
			anyEmitted = true
		}
		i = bodyLen
	}
	if len(pendingRestore) > 0 {
		e.feedLiveLines(pendingRestore)
		committed := e.materializeLive()
		e.storeCommit(bufferEnd, committed, false)
		e.sawDot = true
	} else if !anyEmitted && trailingDot {
		e.feedLiveLines([]string{"."})
		e.sawDot = true
		e.storeCommit(bufferEnd, nil, true)
		if e.history != nil {
			var tip any
			if e.history.Length() > 0 {
				tip, _ = e.history.PeekAfter(e.history.Length() - 1)
			} else {
				tip = e.peekCommit()
			}
			e.history.RecordOwned(HistoryEntry{
				Kind:        HistoryKindDot,
				BufferStart: bufferStart,
				BufferEnd:   bufferEnd,
				Wire:        ".\n",
				HasWire:     true,
				Before:      tip,
				After:       tip,
				Diff:        nil,
			})
		}
		e.allocPhaseSeq()
		e.emitChunk(nil)
	} else if !anyEmitted && isTail && len(lines) > 0 {
		e.feedLiveLines(lines)
		e.storeCommit(bufferEnd, nil, true)
		e.allocPhaseSeq()
		var diff any
		if e.emitDiff {
			diff = e.materializeLive()
		}
		e.emitChunk(diff)
	}
	e.sawDot = e.sawDot || trailingDot || anyEmitted
}

func (e *DotCheckpointEngine) emitCoverChunk(
	wireLines []string,
	tombstone map[string]any,
	bufferStart, bufferEnd int,
	kind string,
	committedDiff bool,
) {
	e.allocPhaseSeq()
	var before any
	if e.history != nil {
		if e.history.Length() > 0 {
			before, _ = e.history.PeekAfter(e.history.Length() - 1)
		} else {
			before = e.peekCommit()
		}
	}
	e.sawDot = true
	wire := LinesToWire(wireLines)
	var diff any
	if e.emitDiff {
		if tombstone != nil {
			diff = xaiop.CloneJSON(tombstone)
			e.storeCommit(bufferEnd, nil, true)
		} else if committedDiff {
			diff = e.materializeLive()
			e.storeCommit(bufferEnd, nil, true)
		} else {
			built := e.buildDiff(wire)
			diff = built.diff
			e.storeCommit(bufferEnd, built.committed, built.fromLive)
		}
	} else {
		e.storeCommit(bufferEnd, nil, true)
	}
	if e.history != nil {
		e.history.RecordOwned(HistoryEntry{
			Kind:        kind,
			BufferStart: bufferStart,
			BufferEnd:   bufferEnd,
			Wire:        wire,
			HasWire:     true,
			Before:      before,
			After:       e.peekCommit(),
			Diff:        diff,
		})
	}
	e.emitChunk(diff)
}

// acceptLine returns the (possibly rewritten) line and whether it was accepted.
// Value returns keep the no-interceptor hot path free of per-line heap escapes.
func (e *DotCheckpointEngine) acceptLine(line string) (string, bool) {
	if len(e.lineInterceptors) == 0 {
		return line, true
	}
	meta := map[string]any{"kind": xaiop.ClassifyLine(line)}
	out, ok := xaiop.RunLineInterceptChain(line, meta, e.lineInterceptors)
	if !ok {
		return "", false
	}
	return out, true
}

func (e *DotCheckpointEngine) applyAnnotationSpans(lines []string) []string {
	if len(e.annotationSpanHandlers) == 0 {
		return lines
	}
	result := ApplyAnnotationSpans(lines, e.annotationSpanHandlers)
	e.typeCheckEscapePaths = result.EscapePaths
	return result.Lines
}

func (e *DotCheckpointEngine) phaseWire(lines []string, bufferStart, bufferEnd int) string {
	if len(e.lineInterceptors) > 0 || len(e.annotationSpanHandlers) > 0 {
		return LinesToWire(lines)
	}
	if bufferStart >= 0 && bufferEnd <= len(e.buf) && bufferStart <= bufferEnd {
		return string(e.buf[bufferStart:bufferEnd])
	}
	return LinesToWire(lines)
}

func (e *DotCheckpointEngine) allocPhaseSeq() *int {
	if !e.phaseSeqEnabled {
		return nil
	}
	e.phaseSeq++
	e.pendingSeqs = append(e.pendingSeqs, e.phaseSeq)
	if len(e.logSeqQueue) > 0 {
		e.pendingLogSeqs = append(e.pendingLogSeqs, e.logSeqQueue[0])
		e.logSeqQueue = e.logSeqQueue[1:]
	}
	seq := e.phaseSeq
	return &seq
}

func (e *DotCheckpointEngine) emitChunk(diff any) {
	seqs := e.pendingSeqs
	e.pendingSeqs = nil
	logSeqs := e.pendingLogSeqs
	e.pendingLogSeqs = nil
	cb := e.hooks.OnChunk
	if cb == nil {
		return
	}
	var meta map[string]any
	if len(seqs) > 0 || len(logSeqs) > 0 {
		meta = map[string]any{}
		if len(seqs) > 0 {
			meta["seqs"] = append([]int(nil), seqs...)
			meta["seq"] = seqs[len(seqs)-1]
		}
		if len(logSeqs) > 0 {
			meta["logSeqs"] = append([]int(nil), logSeqs...)
			meta["logSeq"] = logSeqs[len(logSeqs)-1]
		}
	}
	cb(diff, meta)
}

func (e *DotCheckpointEngine) ensureLive() {
	if e.live == nil {
		e.live = xaiop.NewLiveParserWithOptions(e.parseOpts())
	}
}

func (e *DotCheckpointEngine) peekCommit() any {
	if e.commitFromLive && e.live != nil {
		return e.materializeLive()
	}
	return e.committedSnap
}

func (e *DotCheckpointEngine) noteLimit(kind string) {
	if e.inLimit {
		return
	}
	limit := e.treeLimit
	length := e.treeLen
	if kind == "line" {
		limit = e.lineLimit
		length = e.openLineLen
	}
	if limit <= 0 || len(e.limitHooks) == 0 {
		return
	}
	if length < limit {
		if kind == "line" {
			e.lineArmed = true
		} else {
			e.treeArmed = true
		}
		return
	}
	armed := e.treeArmed
	if kind == "line" {
		armed = e.lineArmed
	}
	if !armed {
		return
	}
	if kind == "line" {
		e.lineArmed = false
	} else {
		e.treeArmed = false
	}
	notice := map[string]any{"kind": kind, "length": length, "limit": limit, "paths": e.noticePaths}
	e.inLimit = true
	defer func() {
		e.inLimit = false
		now := e.treeLen
		lim := e.treeLimit
		if kind == "line" {
			now = e.openLineLen
			lim = e.lineLimit
		}
		if now < lim {
			if kind == "line" {
				e.lineArmed = true
			} else {
				e.treeArmed = true
			}
		}
	}()
	hooks := append([]func(map[string]any){}, e.limitHooks...)
	for _, fn := range hooks {
		fn(notice)
	}
}

func (e *DotCheckpointEngine) observeOpenLine(chunk string) {
	i := 0
	for i < len(chunk) {
		n := strings.IndexByte(chunk[i:], '\n')
		r := strings.IndexByte(chunk[i:], '\r')
		cut := -1
		switch {
		case n >= 0 && r >= 0:
			if n < r {
				cut = i + n
			} else {
				cut = i + r
			}
		case n >= 0:
			cut = i + n
		case r >= 0:
			cut = i + r
		}
		end := len(chunk)
		if cut >= 0 {
			end = cut
		}
		e.absorbOpenPiece(chunk[i:end])
		if cut < 0 {
			return
		}
		e.openStarted = false
		e.openStructural = false
		e.openValue = false
		e.openLineLen = 0
		e.lineArmed = true
		i = cut + 1
		if chunk[cut] == '\r' && i < len(chunk) && chunk[i] == '\n' {
			i++
		}
	}
}

func (e *DotCheckpointEngine) absorbOpenPiece(piece string) {
	if piece == "" {
		return
	}
	i := 0
	if !e.openStarted {
		e.openStarted = true
		e.openStructural = strings.ContainsRune("><=!&@?#-", rune(piece[0]))
		if e.openStructural {
			return
		}
	} else if e.openStructural {
		return
	}
	if !e.openValue {
		colon := strings.IndexByte(piece[i:], ':')
		if colon < 0 {
			return
		}
		e.openValue = true
		i += colon + 1
	}
	add := len(piece) - i
	if add <= 0 {
		return
	}
	e.openLineLen += add
	e.noteLimit("line")
}

func (e *DotCheckpointEngine) accountTreeLine(line string) {
	if line == "" || line == "." {
		return
	}
	structural := strings.ContainsRune("><=!&@?#-", rune(line[0]))
	colon := strings.IndexByte(line, ':')
	size := len(line)
	if !structural && colon >= 0 {
		size = colon + (len(line) - colon - 1)
	}
	e.treeLen += size
	e.noteLimit("tree")
}

// RetainEvents keeps content lines after Push. The default drops that batch.
func (e *DotCheckpointEngine) RetainEvents() {
	e.retainEvents = true
	if e.events == nil {
		e.events = []string{}
	}
}

// Events is the retained content-line log. Empty when retention is off.
func (e *DotCheckpointEngine) Events() []string {
	out := make([]string, len(e.events))
	copy(out, e.events)
	return out
}

func (e *DotCheckpointEngine) noteEvent(line string) {
	colon := strings.IndexByte(line, ':')
	if colon > 0 && !strings.HasPrefix(line, ">") && !strings.HasPrefix(line, "<") &&
		!strings.HasPrefix(line, "!") && !strings.HasPrefix(line, "@") &&
		!strings.HasPrefix(line, "=") && !strings.HasPrefix(line, "&") {
		e.events = append(e.events, line)
	}
}

// Watch records a path. Unwatched sibling keys are not fed into the live tree.
func (e *DotCheckpointEngine) Watch(path []string) *DotCheckpointEngine {
	if path == nil {
		return e
	}
	e.watches = append(e.watches, append([]string(nil), path...))
	return e
}

func (e *DotCheckpointEngine) feedLiveLines(lines []string) {
	e.ensureLive()
	e.committedSnap = nil
	e.commitFromLive = true
	visible := lines
	if len(e.watches) > 0 {
		visible = e.visibleLines(lines)
	}
	e.live.FeedLines(visible)
	for _, line := range visible {
		e.accountTreeLine(line)
	}
	if e.retainEvents {
		for _, line := range visible {
			e.noteEvent(line)
		}
	}
}

func (e *DotCheckpointEngine) visibleLines(lines []string) []string {
	if len(e.watches) == 0 {
		return lines
	}
	out := make([]string, 0, len(lines))
	for _, line := range lines {
		if e.watchOmit > 0 {
			e.bumpWatchOmit(line)
			continue
		}
		if enter, ok := e.watchEnter(line); ok && enter[len(enter)-1] != "" && !e.watchKeeps(enter) {
			e.watchOmit = 1
			continue
		}
		if colon := strings.IndexByte(line, ':'); colon > 0 && !strings.HasPrefix(line, ">") &&
			!strings.HasPrefix(line, "<") && !strings.HasPrefix(line, "!") &&
			!strings.HasPrefix(line, "@") && !strings.HasPrefix(line, "=") && !strings.HasPrefix(line, "&") {
			path := append(append([]string{}, e.watchStack...), line[:colon])
			if !e.watchKeeps(path) {
				continue
			}
			out = append(out, line)
			continue
		}
		out = append(out, line)
		e.watchMove(line)
	}
	return out
}

func (e *DotCheckpointEngine) watchPrefix(path, sub []string) bool {
	if len(path) > len(sub) {
		return false
	}
	for i := range path {
		if path[i] != sub[i] {
			return false
		}
	}
	return true
}

func (e *DotCheckpointEngine) watchKeeps(path []string) bool {
	for _, sub := range e.watches {
		if e.watchPrefix(path, sub) || e.watchPrefix(sub, path) {
			return true
		}
	}
	return false
}

func (e *DotCheckpointEngine) watchEnter(line string) ([]string, bool) {
	switch {
	case line == ">" || line == "-":
		return nil, false
	case strings.HasPrefix(line, ">") && strings.HasSuffix(line, "-") && len(line) > 2:
		return append(append([]string{}, e.watchStack...), line[1:len(line)-1]), true
	case strings.HasPrefix(line, ">") && len(line) > 1:
		return append(append([]string{}, e.watchStack...), line[1:]), true
	default:
		return nil, false
	}
}

func (e *DotCheckpointEngine) watchMove(line string) {
	switch {
	case line == ">" || line == "-":
		return
	case strings.HasPrefix(line, ">") && strings.HasSuffix(line, "-") && len(line) > 2:
		e.watchStack = append(e.watchStack, line[1:len(line)-1])
	case strings.HasPrefix(line, ">") && len(line) > 1:
		e.watchStack = append(e.watchStack, line[1:])
	case line == "<" || (strings.HasPrefix(line, "<") && len(line) > 1):
		if len(e.watchStack) > 0 {
			e.watchStack = e.watchStack[:len(e.watchStack)-1]
		}
	}
}

func (e *DotCheckpointEngine) bumpWatchOmit(line string) {
	switch {
	case line == ".":
		e.watchOmit = 0
	case line == ">" || line == "-" || (strings.HasPrefix(line, ">") && len(line) > 1):
		e.watchOmit++
	case line == "<" || (strings.HasPrefix(line, "<") && len(line) > 1):
		if e.watchOmit > 0 {
			e.watchOmit--
		}
	}
}

func (e *DotCheckpointEngine) buildDiff(raw string) diffBuild {
	if !e.emitDiff {
		return diffBuild{diff: nil, committed: nil, fromLive: true}
	}
	e.ensureLive()
	// First phase / locate / @ & = ! : Diff is a clone of the live Commit tree (D1 / D2).
	if !e.sawDot || PhaseNeedsPriorTree(raw) {
		if IsEmptyPhaseWire(raw) {
			return diffBuild{diff: nil, committed: nil, fromLive: true}
		}
		return diffBuild{diff: e.materializeLive(), committed: nil, fromLive: true}
	}
	// Later ordinary phase: phase-local Diff with synthetic document root when needed.
	text := WithLeadingDot(EnsureDiffDocumentRoot(raw, e.liveRootKind()))
	diff, err := e.tryParseOwned(text)
	if err != nil {
		if IsEmptyPhaseWire(raw) {
			return diffBuild{diff: nil, committed: nil, fromLive: true}
		}
		return diffBuild{diff: e.materializeLive(), committed: nil, fromLive: true}
	}
	return diffBuild{diff: NormalizeEmptyPhase(raw, diff), committed: nil, fromLive: true}
}

func (e *DotCheckpointEngine) liveRootKind() string {
	if e.live == nil {
		return ""
	}
	kind := e.live.DocKind()
	if kind == "array" || kind == "fragment" || kind == "object" {
		return kind
	}
	v, err := e.live.Value()
	if err == nil {
		if _, ok := v.([]any); ok {
			return "array"
		}
	}
	return "object"
}

func (e *DotCheckpointEngine) storeCommit(at int, snapshot any, fromLive bool) {
	e.committedAt = at
	e.commitFromLive = fromLive
	if fromLive {
		e.committedSnap = nil
	} else {
		e.committedSnap = snapshot
	}
	if e.hooks.OnCommit != nil {
		e.hooks.OnCommit(e.peekCommit())
	}
}

func (e *DotCheckpointEngine) parseOpts() xaiop.ParseOptions {
	opts := xaiop.ParseOptions{SymbolKeys: e.hooks.SymbolKeys}
	if e.hooks.Compat != nil {
		opts.Compat = compat.Resolve(e.hooks.Compat)
	}
	return opts
}

func (e *DotCheckpointEngine) parseOwned(text string) any {
	v, err := e.tryParseOwned(text)
	if err != nil {
		if e.hooks.OnError != nil {
			e.hooks.OnError(err)
		}
		return nil
	}
	return v
}

func (e *DotCheckpointEngine) tryParseOwned(text string) (any, error) {
	if text == "" {
		return nil, nil
	}
	parsed, err := xaiop.ParseWithOptions(text, e.parseOpts())
	if err != nil {
		return nil, err
	}
	return xaiop.MaterializeOwned(parsed), nil
}

func (e *DotCheckpointEngine) materializeLive() any {
	if e.live == nil {
		return nil
	}
	v, err := e.live.Value()
	if err != nil {
		if e.hooks.OnError != nil {
			e.hooks.OnError(err)
		}
		return nil
	}
	return xaiop.MaterializeSnapshot(v)
}

func (e *DotCheckpointEngine) rebuildFromHistoryJump(result *JumpResult) {
	end := result.BufferEnd
	if result.HasWirePrefix {
		e.setBuffer(result.WirePrefix)
	} else if end <= len(e.buf) {
		e.buf = e.buf[:end]
	} else {
		e.buf = e.buf[:minInt(end, len(e.buf))]
	}
	e.live = xaiop.NewLiveParserWithOptions(e.parseOpts())
	if len(e.buf) > 0 {
		if len(e.lineInterceptors) > 0 {
			at := 0
			for at < len(e.buf) {
				line, end, _, ok := readLineAtBytes(e.buf, at, true)
				if !ok {
					break
				}
				at = end
				accepted, kept := e.acceptLine(line)
				if kept {
					e.live.FeedLine(accepted)
				}
			}
		} else {
			e.live.FeedText(string(e.buf))
		}
	}
	e.sawDot = true
	e.segmentStart = len(e.buf)
	e.scanAt = len(e.buf)
	e.phaseLines = nil
	e.committedAt = len(e.buf)
	e.committedSnap = result.After
	e.commitFromLive = false
	e.latestSnapshot = nil
	e.hasLatest = false
	e.closed = false
}

func minInt(a, b int) int {
	if a < b {
		return a
	}
	return b
}
