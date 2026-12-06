package xaiop

import (
	"errors"
	"strconv"
	"strings"
	"unicode"
	"unicode/utf8"
)

const (
	byteModeWalk        = "walk"
	byteModeAddressable = "addressable"
	sinkAppend          = "append"
	sinkReplace         = "replace"
	sinkClone           = "clone"
)

// XaiopByteError is a failure from XaiopByteParser. Code is the joint error id.
type XaiopByteError struct {
	Msg  string
	Code string
	Line *int
}

func (e *XaiopByteError) Error() string {
	if e.Line != nil {
		return "line " + strconv.Itoa(*e.Line) + ": " + e.Msg
	}
	return e.Msg
}

func byteErr(msg, code string, line *int) *XaiopByteError {
	return &XaiopByteError{Msg: msg, Code: code, Line: line}
}

// XaiopByteParser scans the sealed wire one byte at a time.
// Structure lines commit at the physical newline. Content bytes after the
// first colon are delivered before that newline.
// walk keeps a key stack and rejects address operators. addressable feeds
// each finished line to LiveParser.
type XaiopByteParser struct {
	mode          string
	symbolKeys    bool
	demuxControl  bool
	events        []map[string]any
	completed     int
	failed        bool
	finished      bool
	state         string
	lineBuf       strings.Builder
	pending       strings.Builder
	holdSlash     bool
	skipLf        bool
	pendingEmpty  bool
	skipDepth     int
	poison        bool
	recover       string
	openPaths     [][]any
	openKey       *string
	expectBody    bool
	controlHeader string
	partial       []byte
	bom           []byte
	bomDone       bool
	walk          *walkCursor
	live          *LiveParser
	deciders      []func(map[string]any) any
	textPieces    []any
	textTouched   bool
	wireOut       []string
	retainWire    bool
	skipRest      bool
	inDecide      bool
	keepEvents    bool
	watches       [][]any
	forceAll      bool
	omitDepth     int
	openSilent    bool
	lineLen       int
	treeLen       int
	lineLimit     int
	treeLimit     int
	limitHooks    []func(map[string]any)
	treeAt        map[string]int
	lineArmed     bool
	treeArmed     bool
	inLimit       bool
	noticePaths   [][]any
}

// NewXaiopByteParser creates a parser. mode is "walk" or "addressable".
func NewXaiopByteParser(mode string, symbolKeys, demuxControl bool) *XaiopByteParser {
	chosen := byteModeWalk
	if mode == byteModeAddressable {
		chosen = byteModeAddressable
	}
	p := &XaiopByteParser{
		mode:         chosen,
		symbolKeys:   symbolKeys,
		demuxControl: demuxControl,
		state:        "line",
		partial:      make([]byte, 0, 16),
		walk:         newWalkCursor(symbolKeys),
		lineArmed:    true,
		treeArmed:    true,
		treeAt:       map[string]int{},
	}
	if chosen == byteModeAddressable {
		p.live = NewLiveParserWithOptions(ParseOptions{SymbolKeys: symbolKeys})
	}
	p.recover = "off"
	return p
}

// NewXaiopByteParserRecover is NewXaiopByteParser with recover "off", "structure", or "guess".
func NewXaiopByteParserRecover(mode string, symbolKeys, demuxControl bool, recover string) *XaiopByteParser {
	p := NewXaiopByteParser(mode, symbolKeys, demuxControl)
	if recover == "structure" || recover == "guess" {
		p.recover = recover
	}
	return p
}

// Events returns every event emitted so far, including errors.
func (p *XaiopByteParser) Events() []map[string]any { return p.events }

// Push feeds the next chunk. Events land on Events.
func (p *XaiopByteParser) Push(chunk []byte) ([]map[string]any, error) {
	if err := p.guard(); err != nil {
		return nil, err
	}
	start := len(p.events)
	if err := p.ingest(chunk, false); err != nil {
		return p.batch(start), err
	}
	p.flushText()
	return p.batch(start), nil
}

// PushString feeds a UTF-8 chunk.
func (p *XaiopByteParser) PushString(chunk string) ([]map[string]any, error) {
	return p.Push([]byte(chunk))
}

// Finish completes a partial line and drops trailing empty newlines.
func (p *XaiopByteParser) Finish() ([]map[string]any, error) {
	if err := p.guard(); err != nil {
		return nil, err
	}
	start := len(p.events)
	if err := p.ingest(nil, true); err != nil {
		return p.batch(start), err
	}
	if p.holdSlash {
		if p.recover == "off" {
			p.flushText()
			return p.batch(start), p.fail("syntax", "incomplete Content escape (trailing backslash)")
		}
		p.holdSlash = false
	}
	if p.state != "line" {
		if err := p.endLine(); err != nil {
			return p.batch(start), err
		}
	} else if p.expectBody {
		p.emit(controlEvent(p.controlHeader, ""))
		p.expectBody = false
		p.controlHeader = ""
		p.completed++
	}
	p.pendingEmpty = false
	p.flushText()
	p.finished = true
	return p.batch(start), nil
}

// Value returns the addressable tree. walk has no tree.
func (p *XaiopByteParser) Value() (any, error) {
	if p.live == nil {
		return nil, byteErr("walk mode does not materialize a tree", "no-tree", nil)
	}
	return p.live.Value()
}

func (p *XaiopByteParser) batch(start int) []map[string]any {
	out := make([]map[string]any, len(p.events)-start)
	copy(out, p.events[start:])
	if !p.keepEvents {
		p.events = p.events[:start]
	}
	return out
}

// RetainEvents keeps the event log after each push. The default drops the batch once it is returned.
func (p *XaiopByteParser) RetainEvents() { p.keepEvents = true }

// Watch asks the parser to materialize this path and its ancestors, and to skip sibling subtrees.
func (p *XaiopByteParser) Watch(path []any) {
	if p.forceAll {
		return
	}
	p.watches = append(p.watches, append([]any{}, path...))
}

// LineLimit sets the decoded open-content length that notifies OnLimit once per crossing.
func (p *XaiopByteParser) LineLimit(limit int) {
	if limit > 0 {
		p.lineLimit = limit
	} else {
		p.lineLimit = 0
	}
	p.noteLimit("line")
}

// TreeLimit sets the materialized-tree length that notifies OnLimit once per crossing.
func (p *XaiopByteParser) TreeLimit(limit int) {
	if limit > 0 {
		p.treeLimit = limit
	} else {
		p.treeLimit = 0
	}
	p.noteLimit("tree")
}

// OnLimit registers a line or tree ceiling notice. The return value is ignored.
func (p *XaiopByteParser) OnLimit(fn func(map[string]any)) {
	if fn == nil {
		return
	}
	p.limitHooks = append(p.limitHooks, fn)
	p.noteLimit("line")
	p.noteLimit("tree")
}

// ClearLimit turns both ceilings off.
func (p *XaiopByteParser) ClearLimit() {
	p.lineLimit = 0
	p.treeLimit = 0
	p.limitHooks = nil
	p.lineArmed = true
	p.treeArmed = true
}

func (p *XaiopByteParser) growLine(n int) {
	if n <= 0 {
		return
	}
	p.lineLen += n
	p.noteLimit("line")
}

func pathID(path []any) string {
	var b strings.Builder
	for i, part := range path {
		if i > 0 {
			b.WriteByte(0)
		}
		switch v := part.(type) {
		case string:
			b.WriteString(v)
		case int:
			b.WriteString(strconv.Itoa(v))
		case int64:
			b.WriteString(strconv.FormatInt(v, 10))
		default:
			b.WriteByte('?')
		}
	}
	return b.String()
}

func contentCharsGo(value any, raw string) int {
	if s, ok := value.(string); ok {
		return len(s)
	}
	return len(raw)
}

func (p *XaiopByteParser) accountTree(path []any, size int) {
	if p.live == nil {
		return
	}
	if path != nil {
		id := pathID(path)
		prev := p.treeAt[id]
		p.treeAt[id] = size
		p.treeLen += size - prev
		p.noticePaths = [][]any{append([]any{}, path...)}
	} else {
		p.treeLen += size
		p.noticePaths = p.cursorPaths()
	}
	p.noteLimit("tree")
}

func (p *XaiopByteParser) cursorPaths() [][]any {
	if p.live != nil {
		infos, err := p.cursorInfos()
		if err == nil {
			out := make([][]any, 0, len(infos))
			for _, info := range infos {
				out = append(out, append([]any{}, info.Path...))
			}
			return out
		}
	}
	return [][]any{p.walk.path()}
}

func (p *XaiopByteParser) noteLimit(kind string) {
	if p.inLimit {
		return
	}
	limit := p.treeLimit
	length := p.treeLen
	if kind == "line" {
		limit = p.lineLimit
		length = p.lineLen
	}
	if limit <= 0 || len(p.limitHooks) == 0 {
		return
	}
	if length < limit {
		if kind == "line" {
			p.lineArmed = true
		} else {
			p.treeArmed = true
		}
		return
	}
	armed := p.treeArmed
	if kind == "line" {
		armed = p.lineArmed
	}
	if !armed {
		return
	}
	if kind == "line" {
		p.lineArmed = false
	} else {
		p.treeArmed = false
	}
	var paths [][]any
	if kind == "line" && p.openPaths != nil {
		paths = clonePaths(p.openPaths)
	} else if kind == "line" {
		paths = p.cursorPaths()
	} else {
		paths = clonePaths(p.noticePaths)
	}
	notice := map[string]any{"kind": kind, "length": length, "limit": limit, "paths": paths}
	p.inLimit = true
	defer func() {
		p.inLimit = false
		now := p.treeLen
		lim := p.treeLimit
		if kind == "line" {
			now = p.lineLen
			lim = p.lineLimit
		}
		if now < lim {
			if kind == "line" {
				p.lineArmed = true
			} else {
				p.treeArmed = true
			}
		}
	}()
	hooks := append([]func(map[string]any){}, p.limitHooks...)
	for _, fn := range hooks {
		fn(notice)
	}
}

// WatchAll turns path pruning off and keeps every subtree.
func (p *XaiopByteParser) WatchAll() {
	p.forceAll = true
	p.watches = nil
	p.omitDepth = 0
}

func (p *XaiopByteParser) guard() error {
	line := p.completed + 1
	if p.failed {
		return byteErr("byte parser is closed after an error", "closed", &line)
	}
	if p.finished {
		return byteErr("byte parser is finished", "closed", &line)
	}
	return nil
}

func (p *XaiopByteParser) ingest(data []byte, end bool) error {
	if !p.bomDone {
		data = p.consumeBOM(data, end)
		if !p.bomDone {
			return nil
		}
	}
	text, err := p.decodeUTF8(data, end)
	if err != nil {
		return err
	}
	if text == "" {
		return nil
	}
	return p.scan(text)
}

func (p *XaiopByteParser) consumeBOM(data []byte, end bool) []byte {
	all := append(append([]byte{}, p.bom...), data...)
	p.bom = nil
	sig := []byte{0xef, 0xbb, 0xbf}
	prefix := len(all) <= 3
	if prefix {
		for i := 0; i < len(all); i++ {
			if all[i] != sig[i] {
				prefix = false
				break
			}
		}
	}
	if prefix && len(all) < 3 && !end {
		p.bom = all
		return nil
	}
	p.bomDone = true
	start := 0
	if len(all) >= 3 && all[0] == 0xef && all[1] == 0xbb && all[2] == 0xbf {
		start = 3
	}
	return all[start:]
}

func (p *XaiopByteParser) decodeUTF8(data []byte, end bool) (string, error) {
	if len(p.partial) > 0 {
		merged := make([]byte, 0, len(p.partial)+len(data))
		merged = append(merged, p.partial...)
		merged = append(merged, data...)
		data = merged
		p.partial = p.partial[:0]
	}
	if len(data) == 0 {
		return "", nil
	}
	cut := len(data)
	if !end {
		cut = completeUTF8Prefix(data)
	}
	if cut < len(data) {
		p.partial = append(p.partial[:0], data[cut:]...)
		data = data[:cut]
	}
	if len(data) == 0 {
		return "", nil
	}
	if !utf8.Valid(data) {
		if p.recover == "guess" {
			return strings.ToValidUTF8(string(data), "\uFFFD"), nil
		}
		if end && completeUTF8Prefix(data) < len(data) {
			return "", p.fail("utf8", "truncated UTF-8")
		}
		return "", p.fail("utf8", "invalid UTF-8")
	}
	return string(data), nil
}

func (p *XaiopByteParser) scan(text string) error {
	n := len(text)
	for i := 0; i < n; {
		if p.skipLf {
			p.skipLf = false
			if text[i] == '\n' {
				i++
				continue
			}
		}
		var err error
		if p.skipRest {
			i = p.burnLine(text, i)
			continue
		}
		if p.holdSlash || p.state == "line" {
			i, err = p.one(text, i)
		} else if p.state == "gap" {
			i, err = p.scanGap(text, i)
		} else {
			i, err = p.scanRun(text, i, p.state == "value", p.state == "key")
		}
		if err != nil {
			return err
		}
	}
	return nil
}

func (p *XaiopByteParser) one(text string, i int) (int, error) {
	r, size := utf8.DecodeRuneInString(text[i:])
	if err := p.character(r); err != nil {
		return 0, err
	}
	return i + size, nil
}

func (p *XaiopByteParser) scanRun(text string, i int, isValue, stopColon bool) (int, error) {
	n := len(text)
	start := i
	for i < n {
		c := text[i]
		if c < 0x80 {
			if c == '\n' || c == '\r' || (isValue && c == '\\') || (stopColon && c == ':') {
				break
			}
			i++
			continue
		}
		_, size := utf8.DecodeRuneInString(text[i:])
		if size <= 0 {
			size = 1
		}
		i += size
	}
	if i > start {
		slice := text[start:i]
		p.lineBuf.WriteString(slice)
		if isValue {
			p.pending.WriteString(slice)
			p.growLine(len(slice))
		}
	}
	if i < n {
		return p.one(text, i)
	}
	return i, nil
}

func (p *XaiopByteParser) scanGap(text string, i int) (int, error) {
	n := len(text)
	start := i
	for i < n && text[i] == ' ' {
		i++
	}
	if i > start {
		p.lineBuf.WriteString(text[start:i])
	}
	if i >= n {
		return i, nil
	}
	if text[i] == '\n' || text[i] == '\r' {
		return p.one(text, i)
	}
	p.state = "value"
	return p.scanRun(text, i, true, false)
}

func completeUTF8Prefix(data []byte) int {
	n := len(data)
	i := n - 1
	cont := 0
	for i >= 0 && cont < 3 && data[i]&0xc0 == 0x80 {
		cont++
		i--
	}
	if i < 0 {
		return n
	}
	lead := data[i]
	need := 1
	switch {
	case lead&0xe0 == 0xc0:
		need = 2
	case lead&0xf0 == 0xe0:
		need = 3
	case lead&0xf8 == 0xf0:
		need = 4
	default:
		return n
	}
	if n-i < need {
		return i
	}
	return n
}

func (p *XaiopByteParser) character(cp rune) error {
	if p.skipLf {
		p.skipLf = false
		if cp == '\n' {
			return nil
		}
	}
	eol := cp == '\n' || cp == '\r'
	if p.state == "line" {
		if eol {
			if cp == '\r' {
				p.skipLf = true
			}
			p.pendingEmpty = true
			return nil
		}
		if p.pendingEmpty {
			if p.skipDepth > 0 {
				p.pendingEmpty = false
			} else if p.recover == "off" {
				p.pendingEmpty = false
				if err := p.fail("syntax", "empty line is a Content syntax error"); err != nil {
					return err
				}
			} else {
				p.pendingEmpty = false
				p.note("drop")
				p.completed++
			}
		}
		if p.mode == byteModeWalk && isAddressHead(cp) && p.recover == "off" {
			p.lineBuf.Reset()
			p.lineBuf.WriteRune(cp)
			return p.fail("address-operator", "walk mode rejects "+string(cp))
		}
		p.lineBuf.Reset()
		p.lineBuf.WriteRune(cp)
		if cp == ':' {
			if err := p.openContent(); err != nil {
				return err
			}
			p.state = "gap"
			return nil
		}
		// `+ ~ ^ % '` stay on the key/colon scan so `+2:x` and `'k:v` remain content.
		if isDeferredOpHead(cp) {
			p.state = "key"
			return nil
		}
		if isLineStartByte(cp) {
			p.state = "struct"
		} else {
			p.state = "key"
		}
		return nil
	}
	if eol {
		if cp == '\r' {
			p.skipLf = true
		}
		return p.endLine()
	}
	switch p.state {
	case "struct":
		p.lineBuf.WriteRune(cp)
		return nil
	case "key":
		if cp == ':' {
			p.lineBuf.WriteRune(cp)
			if err := p.openContent(); err != nil {
				return err
			}
			p.state = "gap"
			return nil
		}
		p.lineBuf.WriteRune(cp)
		return nil
	case "gap":
		if cp == ' ' {
			p.lineBuf.WriteRune(cp)
			return nil
		}
		p.state = "value"
		return p.valueChar(cp)
	default:
		return p.valueChar(cp)
	}
}

func lineShape(line string) string {
	switch {
	case line == ".":
		return "phase"
	case line == "<":
		return "exit"
	case strings.HasPrefix(line, "<"):
		return "popEnter"
	case line == "-" || strings.HasPrefix(line, ">"):
		return "enter"
	default:
		return "other"
	}
}

func isContentLine(line string) bool {
	if line == "" {
		return false
	}
	head, _ := utf8.DecodeRuneInString(line)
	if isDeferredOpHead(head) {
		return strings.Contains(line, ":")
	}
	if operatorHead(head) {
		return false
	}
	return strings.Contains(line, ":")
}

func (p *XaiopByteParser) watching() bool {
	return p.watches != nil && !p.forceAll
}

func pathPrefix(path, sub []any) bool {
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

func (p *XaiopByteParser) keeps(path []any) bool {
	for _, sub := range p.watches {
		if pathPrefix(path, sub) || pathPrefix(sub, path) {
			return true
		}
	}
	return false
}

func (p *XaiopByteParser) keepsAny(paths [][]any) bool {
	for _, path := range paths {
		if p.keeps(path) {
			return true
		}
	}
	return false
}

func (p *XaiopByteParser) contentWatched(paths [][]any, line string) (bool, error) {
	if p.omitDepth > 0 {
		p.bumpOmit(line)
		return false, nil
	}
	return p.keepsAny(paths), nil
}

func (p *XaiopByteParser) structureWatched(line string, lineNo int) (bool, error) {
	if p.omitDepth > 0 {
		p.bumpOmit(line)
		if err := p.walk.applyStructure(line, lineNo); err != nil {
			return false, err
		}
		return false, nil
	}
	shape := lineShape(line)
	if shape == "phase" || shape == "exit" || shape == "popEnter" {
		return true, nil
	}
	next := p.predictEnter(line)
	if next != nil && !p.keeps(next) {
		p.omitDepth = 1
		if err := p.walk.applyStructure(line, lineNo); err != nil {
			return false, err
		}
		return false, nil
	}
	return true, nil
}

func (p *XaiopByteParser) bumpOmit(line string) {
	shape := lineShape(line)
	switch shape {
	case "phase":
		p.omitDepth = 0
		return
	case "enter":
		p.omitDepth++
	case "exit", "popEnter":
		p.omitDepth--
	}
	if p.omitDepth < 0 {
		p.omitDepth = 0
	}
}

func (p *XaiopByteParser) predictEnter(line string) []any {
	infos := p.walk.infos()
	info := infos[0]
	path := append([]any{}, info.Path...)
	if line == ">" || line == "-" {
		if info.Kind == "array" {
			path = append(path, info.Length)
		}
		return path
	}
	if strings.HasPrefix(line, ">") {
		name := line[1:]
		if strings.HasSuffix(name, "-") {
			name = name[:len(name)-1]
		}
		for _, part := range strings.Split(name, ">") {
			if part != "" {
				path = append(path, part)
			}
		}
		return path
	}
	return path
}

func sanitizeName(name string) string {
	var b strings.Builder
	for _, r := range name {
		switch r {
		case ' ', '\t', '\n', '\r', ':', '>', '@', '&':
			continue
		}
		b.WriteRune(r)
	}
	s := strings.TrimLeft(b.String(), "=!.?#-+")
	if s == "" {
		return "_"
	}
	return s
}

func unescapeLoose(value string) string {
	var b strings.Builder
	for i := 0; i < len(value); i++ {
		if value[i] != '\\' {
			b.WriteByte(value[i])
			continue
		}
		if i+1 >= len(value) {
			break
		}
		i++
		switch value[i] {
		case 'n':
			b.WriteByte('\n')
		case 'r':
			b.WriteByte('\r')
		case '\\':
			b.WriteByte('\\')
		default:
			b.WriteByte(value[i])
		}
	}
	return b.String()
}

func displayText(raw string) string {
	i := 0
	if strings.HasPrefix(raw, " ") {
		for i < len(raw) && raw[i] == ' ' {
			i++
		}
	}
	return unescapeLoose(raw[i:])
}

func relaxEscapes(line string) string {
	colon := strings.IndexByte(line, ':')
	if colon < 0 {
		return bareAsContent(line, "object")
	}
	raw := line[colon+1:]
	raw = strings.TrimSuffix(raw, `\`)
	return line[:colon] + ": " + unescapeLoose(raw)
}

func bareAsContent(line, kind string) string {
	if kind == "array" {
		return ": " + line
	}
	return sanitizeName(line) + ": " + line
}

func collapseGT(s string) string {
	var b strings.Builder
	prev := false
	for _, r := range s {
		if r == '>' {
			if prev {
				continue
			}
			prev = true
		} else {
			prev = false
		}
		b.WriteRune(r)
	}
	return b.String()
}

func sanitizeOperator(line string) string {
	collapsed := collapseGT(line)
	if strings.HasPrefix(collapsed, "<") {
		return "<" + sanitizeName(collapsed[1:])
	}
	array := strings.HasPrefix(collapsed, ">") && strings.HasSuffix(collapsed, "-") && len(collapsed) > 2
	body := collapsed
	if strings.HasPrefix(collapsed, ">") || strings.HasPrefix(collapsed, "<") {
		body = collapsed[1:]
	}
	if array {
		body = strings.TrimSuffix(body, "-")
	}
	parts := []string{}
	for _, part := range strings.Split(body, ">") {
		parts = append(parts, sanitizeName(part))
	}
	if len(parts) == 0 || (len(parts) == 1 && parts[0] == "_" && body == "") {
		if array {
			return ">_-"
		}
		return ">_"
	}
	kept := parts
	if len(kept) == 0 {
		if array {
			return ">_-"
		}
		return ">_"
	}
	if array && len(kept) == 1 {
		return ">" + kept[0] + "-"
	}
	return ">" + strings.Join(kept, ">")
}

func enterChain(line string) []string {
	rest := ""
	if len(line) > 0 {
		rest = line[1:]
	}
	if colon := strings.IndexByte(rest, ':'); colon >= 0 {
		rest = rest[:colon]
	}
	out := []string{}
	for _, part := range strings.Split(rest, ">") {
		if part == "" {
			continue
		}
		out = append(out, ">"+sanitizeName(part))
	}
	if len(out) == 0 {
		return []string{">_"}
	}
	return out
}

func questionLines(line string, length int) []string {
	rest := ""
	if len(line) > 0 {
		rest = line[1:]
	}
	if rest != "" && digitsOnly(rest) {
		idx := 0
		for i := 0; i < len(rest); i++ {
			idx = idx*10 + int(rest[i]-'0')
		}
		have := length
		if have < 0 {
			have = 0
		}
		extra := idx - have + 1
		if extra < 1 {
			extra = 1
		}
		out := []string{}
		for i := 0; i < extra; i++ {
			if i > 0 {
				out = append(out, "<")
			}
			out = append(out, ">")
		}
		return out
	}
	if strings.Contains(rest, ":") && !strings.HasPrefix(rest, ":") {
		return []string{">", rest}
	}
	return []string{">"}
}

func digitsOnly(s string) bool {
	if s == "" {
		return false
	}
	for i := 0; i < len(s); i++ {
		if s[i] < '0' || s[i] > '9' {
			return false
		}
	}
	return true
}

func guessLines(line, message, kind string, length int, code string) []string {
	if code == "address-operator" {
		return enterChain(line)
	}
	msg := message
	switch {
	case strings.Contains(msg, "empty line"):
		return nil
	case strings.Contains(msg, "unknown Content escape"), strings.Contains(msg, "incomplete Content escape"):
		return []string{relaxEscapes(line)}
	case strings.Contains(msg, "Bare Label"), strings.Contains(msg, "unknown line form"):
		return []string{bareAsContent(line, kind)}
	case strings.Contains(msg, "invalid label name"), strings.Contains(msg, "same-symbol stacking"):
		return []string{sanitizeOperator(line)}
	case strings.Contains(msg, "< at Root"), strings.Contains(msg, "bare > after fragment"):
		return nil
	case strings.Contains(msg, "bare - cannot open root array"):
		return []string{">_-"}
	case strings.Contains(msg, "while Cursor is inside an array"):
		return []string{"<", line}
	case strings.Contains(msg, "not valid on a scalar"), strings.Contains(msg, "Content is not valid on a scalar"):
		return []string{"<", ">", line}
	case strings.Contains(msg, "only valid at array level"):
		raw := ""
		if i := strings.IndexByte(line, ':'); i >= 0 {
			raw = line[i+1:]
		}
		return []string{">_-", ":" + raw}
	case strings.Contains(msg, "requires an array"):
		return append([]string{">_-"}, questionLines(line, 0)...)
	case strings.Contains(msg, "matched no array"), strings.Contains(msg, "out of range"):
		return questionLines(line, length)
	case strings.Contains(msg, "not found"), strings.Contains(msg, "no match"), strings.Contains(msg, "before any tree"),
		strings.Contains(msg, "empty = path"), strings.Contains(msg, "invalid") && strings.Contains(msg, "path"),
		strings.Contains(msg, "address-operator"):
		if strings.Contains(msg, "empty = path") || strings.Contains(msg, "empty ? selector") {
			return nil
		}
		if strings.HasPrefix(line, "&") {
			return nil
		}
		if strings.HasPrefix(line, "?") {
			return questionLines(line, length)
		}
		return enterChain(line)
	case strings.Contains(msg, "bare &"), strings.Contains(msg, "&path"), strings.Contains(msg, "cannot delete"),
		strings.Contains(msg, "deletes the current"):
		return nil
	case strings.Contains(msg, "broadcast mode is active"):
		return []string{".", line}
	}
	if strings.HasPrefix(line, ">") {
		return []string{sanitizeOperator(line)}
	}
	if line == "-" {
		return []string{">_-"}
	}
	if strings.HasPrefix(line, "<") || line == "." {
		if line == "." {
			return []string{"."}
		}
		return nil
	}
	return []string{bareAsContent(line, kind)}
}

func isAddressHead(cp rune) bool {
	return cp == '=' || cp == '@' || cp == '!' || cp == '?' || cp == '&'
}

func operatorHead(cp rune) bool {
	switch cp {
	case '>', '<', '=', '!', '&', '#', '.', '-', '@', '?':
		return true
	default:
		return false
	}
}

func (p *XaiopByteParser) openContent() error {
	if p.skipDepth > 0 {
		return nil
	}
	raw := p.lineBuf.String()
	colon := strings.LastIndex(raw, ":")
	key := DecodeWireLabel(raw[:colon], p.symbolKeys)
	infos, err := p.cursorInfos()
	if err != nil {
		return err
	}
	if key == "" {
		for _, info := range infos {
			if info.Kind != "array" {
				if p.recover == "structure" {
					p.poison = true
					return nil
				}
				if p.recover != "guess" {
					return p.fail("syntax", ":value scalar Content is only valid at array level")
				}
			}
		}
	}
	paths := make([][]any, 0, len(infos))
	for _, info := range infos {
		path := append([]any{}, info.Path...)
		if info.Kind == "array" {
			path = append(path, info.Length)
			if key != "" {
				path = append(path, key)
			}
		} else {
			path = append(path, key)
		}
		paths = append(paths, path)
	}
	p.openKey = &key
	p.openPaths = paths
	p.openSilent = p.watching() && (p.omitDepth > 0 || !p.keepsAny(paths))
	p.pending.Reset()
	p.holdSlash = false
	if p.openSilent {
		return nil
	}
	p.emit(map[string]any{
		"type":  "content-open",
		"key":   key,
		"paths": paths,
	})
	return nil
}

func (p *XaiopByteParser) valueChar(cp rune) error {
	if p.holdSlash {
		p.holdSlash = false
		p.lineBuf.WriteRune(cp)
		switch cp {
		case 'n':
			p.pending.WriteByte('\n')
			p.growLine(1)
		case 'r':
			p.pending.WriteByte('\r')
			p.growLine(1)
		case '\\':
			p.pending.WriteByte('\\')
			p.growLine(1)
		default:
			if p.recover == "off" {
				p.flushText()
				return p.failAt("syntax", "unknown Content escape \\"+string(cp), true)
			}
			p.pending.WriteRune(cp)
			p.growLine(utf8.RuneLen(cp))
		}
		return nil
	}
	if cp == '\\' {
		p.holdSlash = true
		p.lineBuf.WriteRune(cp)
		return nil
	}
	p.lineBuf.WriteRune(cp)
	p.pending.WriteRune(cp)
	p.growLine(utf8.RuneLen(cp))
	return nil
}

func (p *XaiopByteParser) flushText() {
	if p.openKey == nil || p.pending.Len() == 0 {
		return
	}
	if p.openSilent {
		p.pending.Reset()
		return
	}
	text := p.pending.String()
	p.pending.Reset()
	if len(p.deciders) > 0 {
		verdict := p.callDecide(map[string]any{
			"when":  "text",
			"key":   *p.openKey,
			"paths": clonePaths(p.openPaths),
			"text":  text,
		})
		if verdict == DecideDrop {
			p.textTouched = true
			p.textPieces = append(p.textPieces, nil)
			return
		}
		if s, ok := verdict.(string); ok && s != text {
			text = s
			p.textTouched = true
		}
		p.textPieces = append(p.textPieces, text)
	}
	if text != "" {
		p.emit(map[string]any{
			"type":  "content-text",
			"key":   *p.openKey,
			"paths": p.openPaths,
			"text":  text,
		})
	}
}

func (p *XaiopByteParser) endLine() error {
	if p.holdSlash {
		if p.recover == "off" {
			p.flushText()
			return p.fail("syntax", "incomplete Content escape (trailing backslash)")
		}
		p.holdSlash = false
	}
	p.flushText()
	p.lineLen = 0
	p.lineArmed = true
	line := p.lineBuf.String()
	p.lineBuf.Reset()
	var key *string
	paths := p.openPaths
	if p.openKey != nil {
		k := *p.openKey
		key = &k
	}
	p.openKey = nil
	p.openSilent = false
	p.openPaths = nil
	p.pending.Reset()
	p.state = "line"
	if len(p.deciders) > 0 && p.skipDepth == 0 && !p.poison {
		verdict := p.callDecide(map[string]any{
			"when": "line",
			"raw":  line,
			"view": classifyByteLine(line),
		})
		if verdict == DecideDrop {
			p.cancel(key, paths)
			p.clearText()
			p.completed++
			return nil
		}
		if s, ok := verdict.(string); ok {
			line = s
			p.clearText()
			if !(key != nil && isContentLine(line)) {
				p.cancel(key, paths)
				key = nil
				paths = nil
			}
		}
	}
	if p.skipDepth > 0 {
		return p.skipLine(line, key, paths)
	}
	if p.poison {
		p.poison = false
		p.cancel(key, paths)
		p.note("drop")
		p.completed++
		return nil
	}
	if err := p.drive(line, key, paths); err != nil {
		p.clearText()
		if len(p.deciders) > 0 {
			if handled, herr := p.offer("syntax", err.Error(), line, key, paths, false); handled || herr != nil {
				return herr
			}
		}
		if p.recover != "off" {
			return p.onLineError(line, key, paths, err)
		}
		return p.asSyntax(err)
	}
	return nil
}

func (p *XaiopByteParser) drive(line string, key *string, paths [][]any) error {
	lineNo := p.completed + 1
	if p.expectBody {
		p.emit(controlEvent(p.controlHeader, line))
		if p.retainWire {
			p.wireOut = append(p.wireOut, line)
		}
		p.expectBody = false
		p.controlHeader = ""
		p.completed++
		return nil
	}
	if line == "" {
		if p.recover == "off" {
			return p.fail("syntax", "empty line is a Content syntax error")
		}
		p.note("drop")
		p.completed++
		return nil
	}
	if p.demuxControl && len(line) >= 2 && line[0] == '#' && line[1] == '!' {
		if p.retainWire {
			p.wireOut = append(p.wireOut, line)
		}
		p.expectBody = true
		p.controlHeader = line
		p.completed++
		return nil
	}
	if key != nil || isContentLine(line) {
		colon := strings.IndexByte(line, ':')
		rawValue := ""
		if colon >= 0 {
			rawValue = line[colon+1:]
		}
		useKey := ""
		if key != nil {
			useKey = *key
		} else {
			useKey = DecodeWireLabel(line[:colon], p.symbolKeys)
		}
		value, err := parseValue(rawValue, lineNo)
		if err != nil {
			return err
		}
		feedLine := line
		if p.textTouched {
			var decoded strings.Builder
			for _, part := range p.textPieces {
				if s, ok := part.(string); ok {
					decoded.WriteString(s)
				}
			}
			escaped := escapeContentGo(decoded.String())
			value, err = parseValue(escaped, lineNo)
			if err != nil {
				return err
			}
			head := useKey + ":"
			if colon >= 0 {
				head = line[:colon+1]
			} else if useKey == "" {
				head = ":"
			}
			feedLine = head + escaped
		}
		p.clearText()
		usePaths := paths
		if key == nil {
			usePaths = p.pathsFor(useKey)
		}
		if p.watching() {
			keep, err := p.contentWatched(usePaths, line)
			if err != nil {
				return err
			}
			if !keep {
				if err := p.walk.applyContent(useKey, lineNo); err != nil {
					return err
				}
				p.completed++
				return nil
			}
			if p.live != nil {
				if err := p.walk.applyContent(useKey, lineNo); err != nil {
					return err
				}
			}
		}
		if err := p.feed(feedLine, useKey, lineNo, true); err != nil {
			return err
		}
		if p.live != nil {
			var path []any
			if len(usePaths) > 0 {
				path = usePaths[0]
			}
			p.accountTree(path, contentCharsGo(value, rawValue)+len(useKey))
		}
		if key == nil {
			p.emit(map[string]any{"type": "content-open", "key": useKey, "paths": usePaths})
			if text := displayText(rawValue); text != "" {
				p.emit(map[string]any{"type": "content-text", "key": useKey, "paths": usePaths, "text": text})
			}
		}
		p.emit(map[string]any{"type": "content-commit", "key": useKey, "paths": usePaths, "value": value})
		p.remember(feedLine)
		p.completed++
		return nil
	}
	p.clearText()
	if p.watching() {
		keep, err := p.structureWatched(line, lineNo)
		if err != nil {
			return err
		}
		if !keep {
			p.completed++
			return nil
		}
		if p.live != nil {
			if err := p.walk.applyStructure(line, lineNo); err != nil {
				return err
			}
		}
	}
	if err := p.feed(line, "", lineNo, false); err != nil {
		return err
	}
	if p.live != nil && line != "." {
		p.accountTree(nil, len(line))
	}
	p.emitStructure(line)
	p.remember(line)
	p.completed++
	return nil
}

func (p *XaiopByteParser) feed(line, key string, lineNo int, content bool) error {
	if p.live != nil {
		return p.live.p.feedLineFast(line)
	}
	if content {
		return p.walk.applyContent(key, lineNo)
	}
	return p.walk.applyStructure(line, lineNo)
}

func (p *XaiopByteParser) emitStructure(line string) {
	view := classifyByteLine(line)
	infos, _ := p.cursorInfos()
	cursors := make([][]any, 0, len(infos))
	for _, info := range infos {
		cursors = append(cursors, append([]any{}, info.Path...))
	}
	p.emit(map[string]any{
		"type": "structure", "kind": view.kind, "raw": line,
		"name": view.name, "arg": view.arg, "annotation": view.annotation, "cursors": cursors,
	})
}

func (p *XaiopByteParser) pathsFor(key string) [][]any {
	infos, _ := p.cursorInfos()
	paths := make([][]any, 0, len(infos))
	for _, info := range infos {
		path := append([]any{}, info.Path...)
		if info.Kind == "array" {
			path = append(path, info.Length)
			if key != "" {
				path = append(path, key)
			}
		} else {
			path = append(path, key)
		}
		paths = append(paths, path)
	}
	return paths
}

func (p *XaiopByteParser) cursorSample() (kind string, length int, broadcast bool) {
	infos, _ := p.cursorInfos()
	if len(infos) == 0 {
		return "none", -1, false
	}
	return infos[0].Kind, infos[0].Length, len(infos) > 1
}

func (p *XaiopByteParser) skipLine(line string, key *string, paths [][]any) error {
	p.cancel(key, paths)
	switch lineShape(line) {
	case "phase":
		p.skipDepth = 0
		return p.drive(line, nil, nil)
	case "enter":
		p.skipDepth++
	case "exit":
		p.skipDepth--
	}
	if p.skipDepth < 0 {
		p.skipDepth = 0
	}
	p.completed++
	return nil
}

func (p *XaiopByteParser) onLineError(line string, key *string, paths [][]any, err error) error {
	message := err.Error()
	var syn *SyntaxError
	if errors.As(err, &syn) {
		message = syn.Message
	} else if strings.HasPrefix(message, "line ") {
		if i := strings.Index(message, ": "); i >= 0 {
			message = message[i+2:]
		}
	}
	code := "syntax"
	var be *XaiopByteError
	if errors.As(err, &be) {
		code = be.Code
		message = be.Msg
	}
	p.cancel(key, paths)
	if p.recover == "structure" {
		shape := lineShape(line)
		_, _, broadcast := p.cursorSample()
		if (shape == "enter" || shape == "popEnter") && !broadcast {
			p.note("skip")
			p.skipDepth = 1
			p.completed++
			return nil
		}
		p.note("drop")
		p.completed++
		return nil
	}
	p.note("rewrite")
	p.completed++
	kind, length, _ := p.cursorSample()
	p.rewriteAll(guessLines(line, message, kind, length, code), 0)
	return nil
}

func (p *XaiopByteParser) rewriteAll(lines []string, depth int) {
	for _, line := range lines {
		if err := p.drive(line, nil, nil); err != nil {
			if depth >= 4 {
				p.note("drop")
				p.completed++
				continue
			}
			message, code := errText(err)
			kind, length, _ := p.cursorSample()
			next := guessLines(line, message, kind, length, code)
			if len(next) == 1 && next[0] == line {
				p.note("drop")
				p.completed++
				continue
			}
			p.note("rewrite")
			p.completed++
			p.rewriteAll(next, depth+1)
		}
	}
}

func errText(err error) (string, string) {
	var syn *SyntaxError
	if errors.As(err, &syn) {
		return syn.Message, "syntax"
	}
	var be *XaiopByteError
	if errors.As(err, &be) {
		return be.Msg, be.Code
	}
	return err.Error(), "syntax"
}

func (p *XaiopByteParser) note(action string) {
	p.emit(map[string]any{"type": "recover", "mode": p.recover, "action": action, "line": p.completed + 1})
}

func (p *XaiopByteParser) cancel(key *string, paths [][]any) {
	if key == nil {
		return
	}
	p.emit(map[string]any{"type": "content-cancel", "key": *key, "paths": paths})
}

func (p *XaiopByteParser) cursorInfos() ([]CursorInfo, error) {
	if p.live != nil {
		return p.live.CursorInfos()
	}
	return p.walk.infos(), nil
}

func (p *XaiopByteParser) asSyntax(err error) error {
	var be *XaiopByteError
	if errors.As(err, &be) {
		if !p.failed {
			p.failed = true
			ev := map[string]any{"type": "error", "code": be.Code}
			if be.Line != nil {
				ev["line"] = *be.Line
			}
			p.events = append(p.events, ev)
		}
		return be
	}
	msg := err.Error()
	var syn *SyntaxError
	if errors.As(err, &syn) {
		msg = syn.Message
	} else if strings.HasPrefix(msg, "line ") {
		if i := strings.Index(msg, ": "); i >= 0 && isDigits(msg[5:i]) {
			msg = msg[i+2:]
		}
	}
	return p.fail("syntax", msg)
}

func isDigits(s string) bool {
	if s == "" {
		return false
	}
	for _, r := range s {
		if r < '0' || r > '9' {
			return false
		}
	}
	return true
}

func controlEvent(header, body string) map[string]any {
	return map[string]any{"type": "control", "header": header, "body": body}
}

func (p *XaiopByteParser) fail(code, message string) error {
	return p.failAt(code, message, false)
}

func (p *XaiopByteParser) failAt(code, message string, midLine bool) error {
	if handled, err := p.offer(code, message, p.lineBuf.String(), p.openKey, p.openPaths, midLine); handled || err != nil {
		return err
	}
	line := p.completed + 1
	p.failed = true
	p.events = append(p.events, map[string]any{
		"type": "error",
		"code": code,
		"line": line,
	})
	return byteErr(message, code, &line)
}

func (p *XaiopByteParser) emit(ev map[string]any) {
	if paths, ok := ev["paths"].([][]any); ok {
		ev["paths"] = clonePaths(paths)
	}
	if cursors, ok := ev["cursors"].([][]any); ok {
		ev["cursors"] = clonePaths(cursors)
	}
	p.events = append(p.events, ev)
}

func clonePaths(paths [][]any) [][]any {
	out := make([][]any, len(paths))
	for i, path := range paths {
		out[i] = append([]any{}, path...)
	}
	return out
}

type byteLineView struct {
	kind       string
	name       any
	arg        any
	annotation any
}

func classifyByteLine(raw string) byteLineView {
	v := byteLineView{kind: "unknown", name: nil, arg: nil, annotation: nil}
	switch {
	case raw == ".":
		v.kind = "phase"
	case strings.HasPrefix(raw, "#"):
		v.kind = "annotation"
		v.annotation = raw[1:]
	case raw == "<":
		v.kind = "pop"
	case strings.HasPrefix(raw, "<"):
		v.kind = "pop_enter"
		v.name = raw[1:]
	case strings.HasPrefix(raw, "="):
		v.kind = "locate"
		v.arg = raw[1:]
	case strings.HasPrefix(raw, "@"):
		v.kind = "exact"
		v.arg = raw[1:]
	case strings.HasPrefix(raw, "!"):
		v.kind = "broadcast"
		v.arg = raw[1:]
	case strings.HasPrefix(raw, "&"):
		v.kind = "delete"
		v.arg = raw[1:]
	case strings.HasPrefix(raw, "?"):
		v.kind = "select"
		v.arg = raw[1:]
	case raw == ">":
		v.kind = "object_anon"
	case raw == "-":
		v.kind = "array_anon"
	case strings.HasPrefix(raw, ">") && strings.HasSuffix(raw, "-") && len(raw) > 2:
		v.kind = "array_named"
		v.name = raw[1 : len(raw)-1]
	case strings.HasPrefix(raw, ">") && len(raw) > 1:
		v.kind = "object_named"
		v.name = raw[1:]
	case raw != "" && strings.IndexByte(raw, ':') < 0 && raw[0] == '+':
		v.kind = "insert"
		v.arg = raw[1:]
	case raw != "" && strings.IndexByte(raw, ':') < 0 && raw[0] == '~':
		v.kind = "move"
		v.arg = raw[1:]
	case raw != "" && strings.IndexByte(raw, ':') < 0 && raw[0] == '^':
		v.kind = "copy"
		v.arg = raw[1:]
	case raw != "" && strings.IndexByte(raw, ':') < 0 && raw[0] == '%':
		v.kind = "rename"
		v.arg = raw[1:]
	default:
		if colon := strings.IndexByte(raw, ':'); colon >= 0 {
			v.kind = "content"
		}
	}
	return v
}

// XaiopSink is append / replace / clone over one byte parser.
type XaiopSink struct {
	parser   *XaiopByteParser
	subs     []sinkSub
	onEvents []func(map[string]any)
}

type sinkSub struct {
	path      []any
	mode      string
	onText    func(string, map[string]any)
	onCommit  func(any, map[string]any)
	onCancel  func(map[string]any)
	onRecover func(map[string]any)
}

// NewXaiopSink builds a sink on a fresh byte parser.
func NewXaiopSink(mode string, symbolKeys, demuxControl bool) *XaiopSink {
	return NewXaiopSinkRecover(mode, symbolKeys, demuxControl, "off")
}

// NewXaiopSinkRecover builds a sink with recover "off", "structure", or "guess".
func NewXaiopSinkRecover(mode string, symbolKeys, demuxControl bool, recover string) *XaiopSink {
	return &XaiopSink{parser: NewXaiopByteParserRecover(mode, symbolKeys, demuxControl, recover)}
}

// On subscribes to one exact cursor path.
func (s *XaiopSink) On(path []any, mode string, onText func(string, map[string]any), onCommit func(any, map[string]any)) *XaiopSink {
	return s.OnHooks(path, mode, onText, onCommit, nil, nil)
}

// OnHooks subscribes with cancel and recover notices for that path.
func (s *XaiopSink) OnHooks(path []any, mode string, onText func(string, map[string]any), onCommit func(any, map[string]any), onCancel func(map[string]any), onRecover func(map[string]any)) *XaiopSink {
	cp := append([]any{}, path...)
	s.parser.Watch(cp)
	s.subs = append(s.subs, sinkSub{path: cp, mode: mode, onText: onText, onCommit: onCommit, onCancel: onCancel, onRecover: onRecover})
	return s
}

// OnEvent forwards each parser event unchanged.
func (s *XaiopSink) OnEvent(fn func(map[string]any)) *XaiopSink {
	if fn != nil {
		s.parser.WatchAll()
		s.onEvents = append(s.onEvents, fn)
	}
	return s
}

// Push feeds a string chunk and dispatches sink callbacks.
func (s *XaiopSink) PushString(chunk string) ([]map[string]any, error) {
	batch, err := s.parser.PushString(chunk)
	s.dispatch(batch)
	return batch, err
}

// Finish finishes the parser and dispatches sink callbacks.
func (s *XaiopSink) Finish() ([]map[string]any, error) {
	batch, err := s.parser.Finish()
	s.dispatch(batch)
	return batch, err
}

// Value returns the addressable tree.
func (s *XaiopSink) Value() (any, error) { return s.parser.Value() }

func (s *XaiopSink) dispatch(batch []map[string]any) {
	var retracted []*sinkSub
	for _, ev := range batch {
		for _, fn := range s.onEvents {
			fn(ev)
		}
		typ, _ := ev["type"].(string)
		if typ == "content-cancel" {
			paths, _ := ev["paths"].([][]any)
			for i := range s.subs {
				sub := &s.subs[i]
				if !pathHit(paths, sub.path) {
					continue
				}
				retracted = append(retracted, sub)
				if sub.onCancel != nil {
					sub.onCancel(ev)
				}
			}
			continue
		}
		if typ == "recover" {
			for _, sub := range retracted {
				if sub.onRecover != nil {
					sub.onRecover(ev)
				}
			}
			retracted = nil
			continue
		}
		if typ != "content-text" && typ != "content-commit" {
			continue
		}
		paths, _ := ev["paths"].([][]any)
		for i := range s.subs {
			sub := &s.subs[i]
			if !pathHit(paths, sub.path) {
				continue
			}
			if typ == "content-text" && sub.mode == sinkAppend && sub.onText != nil {
				sub.onText(ev["text"].(string), ev)
			}
			if typ == "content-commit" && sub.onCommit != nil && sub.mode != sinkAppend {
				value := ev["value"]
				if sub.mode == sinkClone {
					value = CloneJSON(value)
				}
				sub.onCommit(value, ev)
			}
		}
	}
}

func pathHit(paths [][]any, want []any) bool {
	for _, path := range paths {
		if len(path) != len(want) {
			continue
		}
		match := true
		for i := range path {
			if path[i] != want[i] {
				match = false
				break
			}
		}
		if match {
			return true
		}
	}
	return false
}

type walkNode struct {
	t    string
	kids []*walkNode
	obj  map[string]*walkNode
}

type walkFrame struct {
	node     *walkNode
	key      string
	hasKey   bool
	index    int
	hasIndex bool
}

type walkCursor struct {
	symbolKeys bool
	docKind    string
	root       *walkNode
	stack      []walkFrame
}

func newWalkCursor(symbolKeys bool) *walkCursor {
	return &walkCursor{symbolKeys: symbolKeys, docKind: "none"}
}

func (w *walkCursor) path() []any {
	segs := make([]any, 0)
	for _, fr := range w.stack {
		if fr.hasKey {
			segs = append(segs, fr.key)
		}
		if fr.hasIndex {
			segs = append(segs, fr.index)
		}
	}
	return segs
}

func (w *walkCursor) infos() []CursorInfo {
	if len(w.stack) == 0 {
		return []CursorInfo{{Path: []any{}, Kind: "none", Length: -1}}
	}
	top := w.stack[len(w.stack)-1]
	kind := top.node.t
	if w.docKind == "fragment" && len(w.stack) == 1 {
		kind = "fragment"
	}
	length := -1
	if top.node.t == "array" {
		length = len(top.node.kids)
	}
	return []CursorInfo{{Path: w.path(), Kind: kind, Length: length}}
}

func (w *walkCursor) applyContent(key string, line int) error {
	if w.docKind == "none" {
		w.ensureFragment()
	}
	cur, err := w.current(line)
	if err != nil {
		return err
	}
	if cur.node.t == "scalar" {
		return &SyntaxError{Message: "Content is not valid on a scalar array element (use & to delete or . to reset)", Line: line}
	}
	if cur.node.t == "array" {
		cur.node.kids = append(cur.node.kids, &walkNode{t: "scalar"})
		return nil
	}
	if key == "" {
		return &SyntaxError{Message: ":value scalar Content is only valid at array level", Line: line}
	}
	if cur.node.obj == nil {
		cur.node.obj = map[string]*walkNode{}
	}
	cur.node.obj[key] = &walkNode{t: "scalar"}
	return nil
}

func (w *walkCursor) applyStructure(lineText string, lineNo int) error {
	if lineText == "" {
		return &SyntaxError{Message: "empty line is a Content syntax error", Line: lineNo}
	}
	head, _ := utf8.DecodeRuneInString(lineText)
	if isDeferredOpHead(head) && strings.IndexByte(lineText, ':') < 0 {
		return nil
	}
	if !operatorHead(head) {
		return &SyntaxError{Message: "Bare Label or unknown line form: " + quoteLabel(lineText), Line: lineNo}
	}
	if head == '#' {
		return nil
	}
	if lineText == "." {
		w.reset()
		return nil
	}
	if lineText == "<" {
		return w.pop(lineNo)
	}
	if head == '<' && len(lineText) > 1 {
		name := DecodeWireLabel(lineText[1:], w.symbolKeys)
		if err := byteAssertName(name, w.symbolKeys, lineNo); err != nil {
			return err
		}
		if err := w.pop(lineNo); err != nil {
			return err
		}
		return w.namedObject(name, lineNo)
	}
	if isAddressHead(head) {
		return byteErr("walk mode rejects "+string(head), "address-operator", &lineNo)
	}
	if lineText == ">" {
		return w.anonObject(lineNo)
	}
	if lineText == "-" {
		return w.anonArray(lineNo)
	}
	if head == '>' && len(lineText) > 2 && strings.HasSuffix(lineText, "-") {
		name := DecodeWireLabel(lineText[1:len(lineText)-1], w.symbolKeys)
		if err := byteAssertName(name, w.symbolKeys, lineNo); err != nil {
			return err
		}
		return w.namedArray(name, lineNo)
	}
	if head == '>' && len(lineText) > 1 {
		if strings.Contains(lineText, ">>") {
			return &SyntaxError{Message: "same-symbol stacking >> is forbidden", Line: lineNo}
		}
		name := lineText[1:]
		if strings.Contains(name, ">") {
			parts := strings.Split(name, ">")
			logical := make([]string, len(parts))
			for i, part := range parts {
				decoded := DecodeWireLabel(part, w.symbolKeys)
				if err := byteAssertName(decoded, w.symbolKeys, lineNo); err != nil {
					return err
				}
				logical[i] = decoded
			}
			for _, part := range logical {
				if err := w.namedObject(part, lineNo); err != nil {
					return err
				}
			}
			return nil
		}
		logical := DecodeWireLabel(name, w.symbolKeys)
		if err := byteAssertName(logical, w.symbolKeys, lineNo); err != nil {
			return err
		}
		return w.namedObject(logical, lineNo)
	}
	return &SyntaxError{Message: "Bare Label or unknown line form: " + quoteLabel(lineText), Line: lineNo}
}

func (w *walkCursor) ensureFragment() {
	if w.docKind == "object" || w.docKind == "array" {
		return
	}
	if w.docKind != "fragment" {
		w.docKind = "fragment"
		w.root = &walkNode{t: "object", obj: map[string]*walkNode{}}
		w.stack = []walkFrame{{node: w.root}}
	}
	if len(w.stack) == 0 {
		w.stack = []walkFrame{{node: w.root}}
	}
}

func (w *walkCursor) current(line int) (*walkFrame, error) {
	if len(w.stack) == 0 {
		return nil, &SyntaxError{Message: "Cursor is at Root with no container", Line: line}
	}
	return &w.stack[len(w.stack)-1], nil
}

func (w *walkCursor) pop(line int) error {
	if len(w.stack) <= 1 {
		return &SyntaxError{Message: "< at Root is illegal", Line: line}
	}
	w.stack = w.stack[:len(w.stack)-1]
	return nil
}

func (w *walkCursor) reset() {
	if w.docKind == "none" {
		w.stack = nil
		return
	}
	w.stack = []walkFrame{{node: w.root}}
}

func (w *walkCursor) anonObject(line int) error {
	if w.docKind == "none" {
		w.root = &walkNode{t: "object", obj: map[string]*walkNode{}}
		w.docKind = "object"
		w.stack = []walkFrame{{node: w.root}}
		return nil
	}
	if w.docKind == "fragment" {
		return &SyntaxError{Message: "bare > after fragment bindings: declare anonymous root first with a leading >, or stay in fragment with >name", Line: line}
	}
	cur, err := w.current(line)
	if err != nil {
		return err
	}
	if cur.node.t == "array" {
		idx := len(cur.node.kids)
		child := &walkNode{t: "object", obj: map[string]*walkNode{}}
		cur.node.kids = append(cur.node.kids, child)
		w.stack = append(w.stack, walkFrame{node: child, index: idx, hasIndex: true})
		return nil
	}
	if cur.node.t == "object" {
		return nil
	}
	return &SyntaxError{Message: "bare > creates an array element or root object; unexpected Cursor kind", Line: line}
}

func (w *walkCursor) anonArray(line int) error {
	if w.docKind == "none" {
		w.root = &walkNode{t: "array"}
		w.docKind = "array"
		w.stack = []walkFrame{{node: w.root}}
		return nil
	}
	if w.docKind == "fragment" {
		return &SyntaxError{Message: "bare - cannot open root array after fragment mode began; start the Stream with -", Line: line}
	}
	cur, err := w.current(line)
	if err != nil {
		return err
	}
	if cur.node.t == "array" {
		idx := len(cur.node.kids)
		child := &walkNode{t: "array"}
		cur.node.kids = append(cur.node.kids, child)
		w.stack = append(w.stack, walkFrame{node: child, index: idx, hasIndex: true})
		return nil
	}
	return &SyntaxError{Message: "bare - opens a nested array element or root array; for a named array use >name-", Line: line}
}

func (w *walkCursor) namedObject(name string, line int) error {
	if w.docKind == "none" || (w.docKind == "fragment" && len(w.stack) == 0) {
		w.ensureFragment()
	}
	cur, err := w.current(line)
	if err != nil {
		return err
	}
	if cur.node.t == "array" {
		return &SyntaxError{Message: ">name while Cursor is inside an array (use < to leave array first): >" + name, Line: line}
	}
	if cur.node.obj == nil {
		cur.node.obj = map[string]*walkNode{}
	}
	if existing := cur.node.obj[name]; existing != nil && existing.t == "object" {
		w.stack = append(w.stack, walkFrame{node: existing, key: name, hasKey: true})
		return nil
	}
	next := &walkNode{t: "object", obj: map[string]*walkNode{}}
	cur.node.obj[name] = next
	w.stack = append(w.stack, walkFrame{node: next, key: name, hasKey: true})
	return nil
}

func (w *walkCursor) namedArray(name string, line int) error {
	if w.docKind == "none" {
		w.ensureFragment()
	}
	cur, err := w.current(line)
	if err != nil {
		return err
	}
	if cur.node.t == "array" {
		return &SyntaxError{Message: ">name- while Cursor is inside an array (use < to leave first): >" + name + "-", Line: line}
	}
	if cur.node.obj == nil {
		cur.node.obj = map[string]*walkNode{}
	}
	if existing := cur.node.obj[name]; existing != nil && existing.t == "array" {
		w.stack = append(w.stack, walkFrame{node: existing, key: name, hasKey: true})
		return nil
	}
	next := &walkNode{t: "array"}
	cur.node.obj[name] = next
	w.stack = append(w.stack, walkFrame{node: next, key: name, hasKey: true})
	return nil
}

func byteAssertName(name string, symbolKeys bool, line int) error {
	if name == "" || strings.Contains(name, ":") || hasSpace(name) {
		return &SyntaxError{Message: "invalid label name: " + quoteLabel(name), Line: line}
	}
	if !symbolKeys && (strings.Contains(name, "@") || strings.Contains(name, "&")) {
		return &SyntaxError{Message: "invalid label name: " + quoteLabel(name), Line: line}
	}
	return nil
}

func hasSpace(name string) bool {
	for _, r := range name {
		if unicode.IsSpace(r) {
			return true
		}
	}
	return false
}

func quoteLabel(s string) string {
	return "\"" + s + "\""
}
