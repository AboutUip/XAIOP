package xaiop

import (
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
	"unsafe"
)

// addrList is the per-array element-address table. It is not part of materialized JSON.
type addrList struct {
	anchor []any
	slots  []*string
}

type typedSeg struct {
	kind  string
	key   string
	index int
	text  string
}

type resolvedSeg struct {
	kind  string
	key   string
	index int
	addr  string
}

type indexRange struct {
	a int
	b int
}

type slotRef struct {
	kind   string
	ptr    *[]any
	obj    map[string]any
	key    string
	parent *[]any
	index  int
}

func (s slotRef) save() {
	if s.ptr == nil {
		return
	}
	switch s.kind {
	case "key":
		if s.obj != nil {
			s.obj[s.key] = *s.ptr
		}
	case "index":
		if s.parent != nil && s.index >= 0 && s.index < len(*s.parent) {
			(*s.parent)[s.index] = *s.ptr
		}
	}
}

type walkPos struct {
	node any
	kind nodeKind
	hold slotRef
}

type createSlot struct {
	parent map[string]any
	key    string
	value  map[string]any
}

type viaRef struct {
	mode  string
	key   string
	index int
	addr  *string
	arr   *[]any
	obj   map[string]any
	hold  slotRef
}

type sourceRef struct {
	via   viaRef
	value any
	kind  nodeKind
}

type movePlan struct {
	creates  []createSlot
	trail    []frame
	hold     slotRef
	finalArr *[]any
	finalObj map[string]any
	mode     string
	index    int
	key      string
	same     bool
	addr     *string
}

type treeEdit struct {
	op    string
	value any
	obj   map[string]any
	key   string
}

type exactPlan struct {
	edits []treeEdit
	trail []frame
}

type delPlan struct {
	op     string
	obj    map[string]any
	key    string
	arr    *[]any
	hold   slotRef
	index  int
	target any
}

func sliceData(s []any) uintptr {
	return uintptr(unsafe.Pointer(unsafe.SliceData(s)))
}

func sameSliceData(a, b []any) bool {
	da, db := sliceData(a), sliceData(b)
	return da != 0 && da == db
}

func (p *parser) addrRec(arr []any) *addrList {
	if p.elemAddrs == nil {
		return nil
	}
	d := sliceData(arr)
	if d == 0 {
		return nil
	}
	return p.elemAddrs[d]
}

func (p *parser) putAddrs(arr []any, slots []*string) {
	d := sliceData(arr)
	if d == 0 {
		return
	}
	if p.elemAddrs == nil {
		p.elemAddrs = map[uintptr]*addrList{}
	}
	p.elemAddrs[d] = &addrList{anchor: arr, slots: slots}
}

func (p *parser) retargetAddrs(before, after []any) {
	if p.elemAddrs == nil {
		return
	}
	old, neu := sliceData(before), sliceData(after)
	if old == 0 || old == neu {
		if rec := p.elemAddrs[neu]; rec != nil {
			rec.anchor = after
		}
		return
	}
	rec := p.elemAddrs[old]
	if rec == nil {
		return
	}
	delete(p.elemAddrs, old)
	rec.anchor = after
	p.elemAddrs[neu] = rec
}

func (p *parser) retargetFrames(before []any, ptr *[]any) {
	if ptr == nil {
		return
	}
	old, neu := sliceData(before), sliceData(*ptr)
	fix := func(st []frame) {
		for i := range st {
			if st[i].arr == nil {
				continue
			}
			d := sliceData(*st[i].arr)
			if d != 0 && (d == old || d == neu) {
				st[i].arr = ptr
				st[i].value = ptr
			}
		}
	}
	fix(p.stack)
	for _, st := range p.broadcastStacks {
		fix(st)
	}
}

func (p *parser) notePush(arr []any, addr *string) {
	if rec := p.addrRec(arr); rec != nil {
		rec.slots = append(rec.slots, addr)
		rec.anchor = arr
		return
	}
	if addr == nil {
		return
	}
	slots := make([]*string, len(arr))
	if len(arr) > 0 {
		slots[len(arr)-1] = addr
	}
	p.putAddrs(arr, slots)
}

func (p *parser) noteInsert(arr []any, index int, addr *string) {
	if rec := p.addrRec(arr); rec == nil {
		if addr != nil {
			slots := make([]*string, len(arr))
			if index >= 0 && index < len(slots) {
				slots[index] = addr
			}
			p.putAddrs(arr, slots)
		}
	} else {
		if index < 0 {
			index = 0
		}
		if index > len(rec.slots) {
			index = len(rec.slots)
		}
		rec.slots = append(rec.slots, nil)
		copy(rec.slots[index+1:], rec.slots[index:])
		rec.slots[index] = addr
		rec.anchor = arr
	}
	p.shiftVia(arr, index, 1)
}

func (p *parser) noteRemove(arr []any, index int) {
	if rec := p.addrRec(arr); rec != nil && index >= 0 && index < len(rec.slots) {
		rec.slots = append(rec.slots[:index], rec.slots[index+1:]...)
		rec.anchor = arr
	}
	p.shiftVia(arr, index, -1)
}

func (p *parser) shiftVia(arr []any, index, delta int) {
	fix := func(st []frame) {
		for i := 1; i < len(st); i++ {
			if st[i-1].kind != kindArray {
				continue
			}
			elems, ok := frameElems(st[i-1])
			if !ok || !sameSliceData(elems, arr) {
				continue
			}
			if delta > 0 {
				if st[i].viaIndex >= index {
					st[i].viaIndex += delta
				}
			} else if st[i].viaIndex > index {
				st[i].viaIndex += delta
			}
		}
	}
	fix(p.stack)
	for _, st := range p.broadcastStacks {
		fix(st)
	}
}

func (p *parser) appendElem(ptr *[]any, v any, addr *string) error {
	if ptr == nil {
		return p.syntax("internal array frame has unexpected value type")
	}
	before := *ptr
	*ptr = append(*ptr, v)
	p.retargetAddrs(before, *ptr)
	p.retargetFrames(before, ptr)
	p.notePush(*ptr, addr)
	return nil
}

func (p *parser) insertElem(ptr *[]any, index int, v any, addr *string) error {
	if ptr == nil {
		return p.syntax("internal array frame has unexpected value type")
	}
	before := *ptr
	a := *ptr
	if index >= len(a) {
		a = append(a, v)
	} else {
		a = append(a, nil)
		copy(a[index+1:], a[index:])
		a[index] = v
	}
	*ptr = a
	p.retargetAddrs(before, *ptr)
	p.retargetFrames(before, ptr)
	p.noteInsert(*ptr, index, addr)
	return nil
}

func (p *parser) removeElem(ptr *[]any, index int) {
	if ptr == nil || index < 0 || index >= len(*ptr) {
		return
	}
	before := *ptr
	a := *ptr
	*ptr = append(a[:index], a[index+1:]...)
	p.retargetAddrs(before, *ptr)
	p.retargetFrames(before, ptr)
	p.noteRemove(*ptr, index)
}

func (p *parser) addrAt(arr []any, index int) *string {
	rec := p.addrRec(arr)
	if rec == nil || index < 0 || index >= len(rec.slots) {
		return nil
	}
	return rec.slots[index]
}

func (p *parser) addrIndex(arr []any, addr string) int {
	rec := p.addrRec(arr)
	if rec == nil {
		return -1
	}
	n := len(rec.slots)
	if len(arr) < n {
		n = len(arr)
	}
	for i := 0; i < n; i++ {
		if rec.slots[i] != nil && *rec.slots[i] == addr {
			return i
		}
	}
	return -1
}

func isValidAddress(addr string) bool {
	if addr == "" {
		return false
	}
	var last rune
	for i := 0; i < len(addr); {
		r, size := utf8.DecodeRuneInString(addr[i:])
		if r == utf8.RuneError && size == 1 {
			return false
		}
		if r <= 0x20 || addrForbidden(r) {
			return false
		}
		last = r
		i += size
	}
	return last != '-'
}

func addrForbidden(r rune) bool {
	switch r {
	case '>', '<', '=', '!', '&', ':', '\'', '?', '#', '@', '%', '+', '~', '^', '.':
		return true
	default:
		return false
	}
}

func (p *parser) cursorsOnArray() bool {
	stacks := p.broadcastStacks
	if stacks == nil {
		stacks = [][]frame{p.stack}
	}
	if len(stacks) == 0 {
		return false
	}
	for _, st := range stacks {
		if len(st) == 0 || st[len(st)-1].kind != kindArray {
			return false
		}
	}
	return true
}

func (p *parser) cursorArrayPtr(fr frame) (*[]any, bool) {
	if fr.arr != nil {
		return fr.arr, true
	}
	if ptr, ok := fr.value.(*[]any); ok && ptr != nil {
		return ptr, true
	}
	return nil, false
}

func (p *parser) appendAddressedObject(addr string) error {
	if !isValidAddress(addr) {
		return p.syntax("invalid element address: " + strconv.Quote(addr))
	}
	stacks := p.broadcastStacks
	if stacks == nil {
		stacks = [][]frame{p.stack}
	}
	counts := map[uintptr]int{}
	for _, st := range stacks {
		if len(st) == 0 || st[len(st)-1].kind != kindArray {
			return p.syntax(">'addr requires an array Cursor")
		}
		arrPtr, ok := p.cursorArrayPtr(st[len(st)-1])
		if !ok {
			return p.syntax(">'addr requires an array Cursor")
		}
		if p.addrIndex(*arrPtr, addr) >= 0 {
			return p.syntax("duplicate element address: " + strconv.Quote(addr))
		}
		if d := sliceData(*arrPtr); d != 0 {
			counts[d]++
		}
	}
	for _, n := range counts {
		if n > 1 {
			return p.syntax("duplicate element address: " + strconv.Quote(addr))
		}
	}
	apply := func() error {
		arrPtr, ok := p.cursorArrayPtr(p.stack[len(p.stack)-1])
		if !ok {
			return p.syntax(">'addr requires an array Cursor")
		}
		obj := map[string]any{}
		a := addr
		if err := p.appendElem(arrPtr, obj, &a); err != nil {
			return err
		}
		f := objFrame(obj, "")
		f.viaIndex = len(*arrPtr) - 1
		p.stack = append(p.stack, f)
		return nil
	}
	if p.broadcastStacks == nil {
		return apply()
	}
	return p.runOnCursors(apply)
}

func (p *parser) appendAddressedScalar(line string) error {
	body := line[1:]
	sp := strings.IndexByte(body, ' ')
	if sp <= 0 {
		return p.syntax("addressed scalar requires one space after the address")
	}
	addr := body[:sp]
	if !isValidAddress(addr) {
		return p.syntax("invalid element address: " + strconv.Quote(addr))
	}
	value, err := parseValue(body[sp+1:], p.lineNo)
	if err != nil {
		return err
	}
	stacks := p.broadcastStacks
	if stacks == nil {
		stacks = [][]frame{p.stack}
	}
	counts := map[uintptr]int{}
	for _, st := range stacks {
		if len(st) == 0 || st[len(st)-1].kind != kindArray {
			return p.syntax("'addr value requires an array Cursor")
		}
		arrPtr, ok := p.cursorArrayPtr(st[len(st)-1])
		if !ok {
			return p.syntax("'addr value requires an array Cursor")
		}
		if p.addrIndex(*arrPtr, addr) >= 0 {
			return p.syntax("duplicate element address: " + strconv.Quote(addr))
		}
		if d := sliceData(*arrPtr); d != 0 {
			counts[d]++
		}
	}
	for _, n := range counts {
		if n > 1 {
			return p.syntax("duplicate element address: " + strconv.Quote(addr))
		}
	}
	apply := func() error {
		arrPtr, ok := p.cursorArrayPtr(p.stack[len(p.stack)-1])
		if !ok {
			return p.syntax("'addr value requires an array Cursor")
		}
		a := addr
		return p.appendElem(arrPtr, value, &a)
	}
	if p.broadcastStacks == nil {
		return apply()
	}
	return p.runOnCursors(apply)
}

func (p *parser) insertEmpty(line string) error {
	if err := p.requireNotBroadcast("+"); err != nil {
		return err
	}
	body := line[1:]
	q := strings.IndexByte(body, '\'')
	nStr := body
	var addr *string
	if q >= 0 {
		nStr = body[:q]
		a := body[q+1:]
		addr = &a
	}
	if !isIndexSelector(nStr) {
		return p.syntax("invalid insert index: " + repr(line))
	}
	if addr != nil && !isValidAddress(*addr) {
		return p.syntax("invalid element address: " + strconv.Quote(*addr))
	}
	if len(p.stack) == 0 || p.stack[len(p.stack)-1].kind != kindArray {
		return p.syntax("+ requires an array Cursor")
	}
	arrPtr, ok := p.cursorArrayPtr(p.stack[len(p.stack)-1])
	if !ok {
		var err error
		arrPtr, err = p.arrayPtrForFrame(len(p.stack) - 1)
		if err != nil {
			return err
		}
		p.stack[len(p.stack)-1].arr = arrPtr
		p.stack[len(p.stack)-1].value = arrPtr
	}
	n, _ := strconv.Atoi(nStr)
	if n > len(*arrPtr) {
		return p.syntax("insert index out of range: " + nStr)
	}
	if addr != nil && p.addrIndex(*arrPtr, *addr) >= 0 {
		return p.syntax("duplicate element address: " + strconv.Quote(*addr))
	}
	obj := map[string]any{}
	if err := p.insertElem(arrPtr, n, obj, addr); err != nil {
		return err
	}
	f := objFrame(obj, "")
	f.viaIndex = n
	p.stack = append(p.stack, f)
	return nil
}

func (p *parser) renameLine(line string) error {
	if err := p.requireNotBroadcast("%"); err != nil {
		return err
	}
	body := line[1:]
	gt := strings.IndexByte(body, '>')
	if gt <= 0 || gt != strings.LastIndexByte(body, '>') || gt == len(body)-1 {
		return p.syntax("invalid rename: " + repr(line))
	}
	oldName := p.logicalName(body[:gt])
	newName := p.logicalName(body[gt+1:])
	if err := assertName(oldName, p.lineNo, p.symbolKeys); err != nil {
		return err
	}
	if err := assertName(newName, p.lineNo, p.symbolKeys); err != nil {
		return err
	}
	if oldName == newName {
		return p.syntax("rename target is the same label")
	}
	if len(p.stack) == 0 {
		return p.syntax("% requires an object or fragment Cursor")
	}
	cur := &p.stack[len(p.stack)-1]
	if cur.kind != kindObject && cur.kind != kindFragment {
		return p.syntax("% requires an object or fragment Cursor")
	}
	obj := cur.obj
	if obj == nil {
		var ok bool
		obj, ok = cur.value.(map[string]any)
		if !ok || obj == nil {
			return p.syntax("% requires an object or fragment Cursor")
		}
		cur.obj = obj
	}
	val, ok := obj[oldName]
	if !ok {
		return p.syntax("rename source missing: " + strconv.Quote(oldName))
	}
	if _, exists := obj[newName]; exists {
		return p.syntax("rename target exists: " + strconv.Quote(newName))
	}
	p.renameObjectKey(obj, oldName, newName, val)
	p.retargetViaKey(obj, oldName, newName)
	return nil
}

func (p *parser) retargetViaKey(obj map[string]any, oldName, newName string) {
	fix := func(st []frame) {
		for i := 1; i < len(st); i++ {
			parent := st[i-1]
			if sameCursorValue(parent.obj, obj) || sameCursorValue(parent.value, obj) {
				if st[i].viaKey == oldName {
					st[i].viaKey = newName
				}
			}
		}
	}
	fix(p.stack)
	for _, st := range p.broadcastStacks {
		fix(st)
	}
}

func (p *parser) predicateIndices(arr []any, rest, raw string, all bool) ([]int, error) {
	colon := strings.IndexByte(rest, ':')
	if colon < 0 {
		return nil, p.syntax("invalid ? selector: " + repr(raw))
	}
	key := p.logicalName(rest[:colon])
	if key == "" {
		return nil, p.syntax("empty ? predicate key")
	}
	if err := assertName(key, p.lineNo, p.symbolKeys); err != nil {
		return nil, err
	}
	want, err := parseValue(rest[colon+1:], p.lineNo)
	if err != nil {
		return nil, err
	}
	var indices []int
	for i, el := range arr {
		m, ok := el.(map[string]any)
		if !ok {
			continue
		}
		got, exists := m[key]
		if exists && valuesMatch(got, want) {
			indices = append(indices, i)
			if !all {
				break
			}
		}
	}
	if len(indices) == 0 {
		return nil, p.syntax("? matched no array elements: " + raw)
	}
	return indices, nil
}

func parseIndexRange(raw string) (indexRange, bool) {
	dots := strings.Index(raw, "..")
	if dots <= 0 {
		return indexRange{}, false
	}
	if strings.Contains(raw[dots+2:], "..") {
		return indexRange{}, false
	}
	a, b := raw[:dots], raw[dots+2:]
	if !isIndexSelector(a) || !isIndexSelector(b) {
		return indexRange{}, false
	}
	ai, _ := strconv.Atoi(a)
	bi, _ := strconv.Atoi(b)
	return indexRange{a: ai, b: bi}, true
}

func pathHasTypedSegment(path string, symbolKeys bool) bool {
	if path == "" {
		return false
	}
	for _, raw := range strings.Split(path, ">") {
		if raw == "" {
			continue
		}
		if symbolKeys && raw[0] == 0x1f {
			continue
		}
		if raw[0] == '?' || raw[0] == '\'' {
			return true
		}
	}
	return false
}

func splitTypedSegments(path string, lineNo int, op string, symbolKeys bool) ([]typedSeg, error) {
	if path == "" {
		return nil, &SyntaxError{Message: "empty " + op + " path", Line: lineNo}
	}
	if strings.Contains(path, ">>") || strings.HasPrefix(path, ">") || strings.HasSuffix(path, ">") || strings.Contains(path, ">>") {
		return nil, &SyntaxError{Message: "invalid " + op + " path: " + repr(path), Line: lineNo}
	}
	parts := strings.Split(path, ">")
	out := make([]typedSeg, 0, len(parts))
	for _, raw := range parts {
		if raw == "" {
			return nil, &SyntaxError{Message: "invalid " + op + " path: " + repr(path), Line: lineNo}
		}
		seg, err := classifyTypedSegment(raw, lineNo, op, symbolKeys)
		if err != nil {
			return nil, err
		}
		out = append(out, seg)
	}
	return out, nil
}

func classifyTypedSegment(raw string, lineNo int, op string, symbolKeys bool) (typedSeg, error) {
	if raw == "" {
		return typedSeg{}, &SyntaxError{Message: "invalid " + op + " path segment: " + repr(raw), Line: lineNo}
	}
	if symbolKeys && raw[0] == 0x1f {
		key := raw[1:]
		if err := assertName(key, lineNo, true); err != nil {
			return typedSeg{}, err
		}
		return typedSeg{kind: "key", key: key}, nil
	}
	if raw[0] == '?' {
		rest := raw[1:]
		if !isIndexSelector(rest) {
			return typedSeg{}, &SyntaxError{Message: "invalid " + op + " path segment: " + repr(raw), Line: lineNo}
		}
		n, _ := strconv.Atoi(rest)
		return typedSeg{kind: "index", index: n}, nil
	}
	if raw[0] == '\'' {
		return typedSeg{kind: "quoted", text: raw}, nil
	}
	if err := assertName(raw, lineNo, symbolKeys); err != nil {
		return typedSeg{}, err
	}
	return typedSeg{kind: "key", key: raw}, nil
}

func resolveAgainst(seg typedSeg, parent nodeKind) resolvedSeg {
	if seg.kind == "index" {
		return resolvedSeg{kind: "index", index: seg.index}
	}
	if seg.kind == "quoted" {
		addr := ""
		if len(seg.text) > 0 {
			addr = seg.text[1:]
		}
		if parent == kindArray && isValidAddress(addr) {
			return resolvedSeg{kind: "addr", addr: addr}
		}
		return resolvedSeg{kind: "key", key: seg.text}
	}
	return resolvedSeg{kind: "key", key: seg.key}
}

func nextWantsArraySlot(seg typedSeg) bool {
	if seg.kind == "index" {
		return true
	}
	if seg.kind == "quoted" && len(seg.text) > 1 {
		return isValidAddress(seg.text[1:])
	}
	return false
}

func jsonKindOf(v any) nodeKind {
	switch v.(type) {
	case map[string]any:
		return kindObject
	case []any, *[]any:
		return kindArray
	default:
		return kindScalar
	}
}

func asMap(v any) (map[string]any, bool) {
	m, ok := v.(map[string]any)
	return m, ok && m != nil
}

func readArray(node any) ([]any, bool) {
	switch t := node.(type) {
	case *[]any:
		if t == nil {
			return nil, false
		}
		return *t, true
	case []any:
		return t, true
	default:
		return nil, false
	}
}

func (p *parser) rememberCanon(ptr *[]any) {
	if p.canon == nil || ptr == nil {
		return
	}
	d := sliceData(*ptr)
	if d == 0 {
		return
	}
	if _, ok := p.canon[d]; !ok {
		p.canon[d] = ptr
	}
}

func (p *parser) canonPtr(v any) (*[]any, bool) {
	switch t := v.(type) {
	case *[]any:
		if t == nil {
			return nil, false
		}
		if p.canon != nil {
			d := sliceData(*t)
			if d != 0 {
				if prev, ok := p.canon[d]; ok {
					return prev, true
				}
				p.canon[d] = t
			}
		}
		return t, true
	case []any:
		if p.canon != nil {
			if d := sliceData(t); d != 0 {
				if prev, ok := p.canon[d]; ok {
					return prev, true
				}
			}
		}
		a := t
		ptr := &a
		if p.canon != nil {
			if d := sliceData(*ptr); d != 0 {
				p.canon[d] = ptr
			}
		}
		return ptr, true
	default:
		return nil, false
	}
}

func (p *parser) withCanon(fn func() error) error {
	prev := p.canon
	p.canon = map[uintptr]*[]any{}
	defer func() { p.canon = prev }()
	return fn()
}

func frameForValue(v any, viaKey string, viaIndex int) frame {
	switch t := v.(type) {
	case map[string]any:
		f := objFrame(t, viaKey)
		if viaIndex >= 0 {
			f.viaIndex = viaIndex
		}
		return f
	case *[]any:
		f := arrFrame(t, viaKey)
		if viaIndex >= 0 {
			f.viaIndex = viaIndex
		}
		return f
	case []any:
		a := t
		ptr := &a
		f := arrFrame(ptr, viaKey)
		if viaIndex >= 0 {
			f.viaIndex = viaIndex
		}
		return f
	default:
		if viaIndex < 0 {
			return scalarFrame(v, -1)
		}
		return scalarFrame(v, viaIndex)
	}
}

func containerFrame(node any, nk nodeKind) frame {
	if nk == kindFragment {
		if m, ok := node.(map[string]any); ok {
			return fragFrame(m)
		}
	}
	return frameForValue(node, "", -1)
}

func containsNode(root, target any) bool {
	if root == nil || target == nil {
		return false
	}
	if sameCursorValue(root, target) {
		return true
	}
	switch r := root.(type) {
	case []any:
		for _, el := range r {
			if containsNode(el, target) {
				return true
			}
		}
	case *[]any:
		if r != nil {
			return containsNode(*r, target)
		}
	case map[string]any:
		for _, el := range r {
			if containsNode(el, target) {
				return true
			}
		}
	}
	return false
}

func cloneValue(v any) any {
	switch t := v.(type) {
	case *[]any:
		if t == nil {
			return []any(nil)
		}
		return CloneJSON(*t)
	default:
		return CloneJSON(v)
	}
}

func publishArray(v any) any {
	if ptr, ok := v.(*[]any); ok && ptr != nil {
		return *ptr
	}
	return v
}

func (p *parser) rootNode() (walkPos, error) {
	switch p.docKind {
	case docArray:
		ptr, ok := p.root.(*[]any)
		if !ok || ptr == nil {
			return walkPos{}, p.syntax("absolute path requires an object or array document")
		}
		p.rememberCanon(ptr)
		return walkPos{node: ptr, kind: kindArray, hold: slotRef{kind: "root", ptr: ptr}}, nil
	case docObject:
		m, ok := p.root.(map[string]any)
		if !ok {
			return walkPos{}, p.syntax("absolute path requires an object or array document")
		}
		return walkPos{node: m, kind: kindObject}, nil
	default:
		return walkPos{}, p.syntax("absolute path requires an object or array document")
	}
}

func (p *parser) moveOrCopy(line string, copy bool) error {
	op := "~"
	if copy {
		op = "^"
	}
	if err := p.requireNotBroadcast(op); err != nil {
		return err
	}
	body := line[1:]
	parts := strings.Split(body, ">>")
	if len(parts) != 2 || parts[0] == "" || parts[1] == "" {
		return p.syntax("move/copy requires exactly one >>")
	}
	p.syncOpenArrays()
	return p.withCanon(func() error {
		srcSegs, err := splitTypedSegments(parts[0], p.lineNo, op, p.symbolKeys)
		if err != nil {
			return err
		}
		dstSegs, err := splitTypedSegments(parts[1], p.lineNo, op, p.symbolKeys)
		if err != nil {
			return err
		}
		src, err := p.resolveSource(srcSegs)
		if err != nil {
			return err
		}
		plan, err := p.planDest(dstSegs, src, copy)
		if err != nil {
			return err
		}
		var carried *string
		if src.via.mode == "index" {
			carried = src.via.addr
		}
		if !copy && carried != nil {
			if plan.mode != "index" || plan.finalArr == nil {
				return p.syntax("element address requires an array slot")
			}
			exist := p.addrIndex(*plan.finalArr, *carried)
			same := src.via.arr != nil && sameSliceData(*src.via.arr, *plan.finalArr)
			if exist >= 0 && !(same && exist == src.via.index) {
				return p.syntax("duplicate element address: " + strconv.Quote(*carried))
			}
		}
		if copy {
			plan.addr = nil
		} else {
			plan.addr = carried
		}
		p.commitMove(src, plan, copy)
		return nil
	})
}

func (p *parser) resolveSource(segs []typedSeg) (sourceRef, error) {
	pos, err := p.rootNode()
	if err != nil {
		return sourceRef{}, err
	}
	node, kind, hold := pos.node, pos.kind, pos.hold
	var via viaRef
	for i, seg := range segs {
		last := i == len(segs)-1
		resolved := resolveAgainst(seg, kind)
		if resolved.kind == "addr" && last {
			return sourceRef{}, p.syntax("move/copy final segment cannot be an address")
		}
		if resolved.kind == "index" || resolved.kind == "addr" {
			if kind != kindArray {
				return sourceRef{}, p.syntax("index requires an array")
			}
			ptr := hold.ptr
			if ptr == nil {
				var ok bool
				ptr, ok = p.canonPtr(node)
				if !ok {
					return sourceRef{}, p.syntax("index requires an array")
				}
				hold.ptr = ptr
			}
			arr := *ptr
			idx := resolved.index
			if resolved.kind == "addr" {
				idx = p.addrIndex(arr, resolved.addr)
			}
			if idx < 0 || idx >= len(arr) {
				return sourceRef{}, p.syntax("move/copy source missing")
			}
			via = viaRef{mode: "index", index: idx, addr: p.addrAt(arr, idx), arr: ptr, hold: hold}
			el := arr[idx]
			if jsonKindOf(el) == kindArray {
				child, ok := p.canonPtr(el)
				if !ok {
					return sourceRef{}, p.syntax("move/copy source missing")
				}
				node = child
				hold = slotRef{kind: "index", ptr: child, parent: ptr, index: idx}
			} else {
				node = el
				hold = slotRef{}
			}
			kind = jsonKindOf(el)
			continue
		}
		if kind == kindArray {
			return sourceRef{}, p.syntax("cannot descend a key through an array")
		}
		obj, ok := asMap(node)
		if !ok {
			return sourceRef{}, p.syntax("cannot descend through a scalar")
		}
		child, exists := obj[resolved.key]
		if !exists {
			return sourceRef{}, p.syntax("move/copy source missing")
		}
		via = viaRef{mode: "key", key: resolved.key, obj: obj}
		if jsonKindOf(child) == kindArray {
			ptr, ok := p.canonPtr(child)
			if !ok {
				return sourceRef{}, p.syntax("move/copy source missing")
			}
			node = ptr
			hold = slotRef{kind: "key", ptr: ptr, obj: obj, key: resolved.key}
		} else {
			node = child
			hold = slotRef{}
		}
		kind = jsonKindOf(child)
	}
	return sourceRef{via: via, value: node, kind: kind}, nil
}

func (p *parser) planDest(segs []typedSeg, src sourceRef, copy bool) (*movePlan, error) {
	pos, err := p.rootNode()
	if err != nil {
		return nil, err
	}
	node, kind, hold := pos.node, pos.kind, pos.hold
	trail := []frame{containerFrame(node, kind)}
	if kind == kindArray && hold.ptr != nil {
		trail = []frame{arrFrame(hold.ptr, "")}
	}
	var creates []createSlot
	var block any
	if !copy && src.kind != kindScalar {
		block = src.value
	}
	touch := func(n any) error {
		if block != nil && n != nil && containsNode(block, n) {
			return p.syntax("move into own subtree")
		}
		return nil
	}
	for i, seg := range segs {
		last := i == len(segs)-1
		if err := touch(node); err != nil {
			return nil, err
		}
		resolved := resolveAgainst(seg, kind)
		if !last && (resolved.kind == "index" || resolved.kind == "addr") {
			if kind != kindArray {
				return nil, p.syntax("index requires an array")
			}
			ptr := hold.ptr
			if ptr == nil {
				var ok bool
				ptr, ok = p.canonPtr(node)
				if !ok {
					return nil, p.syntax("index requires an array")
				}
			}
			arr := *ptr
			idx := resolved.index
			if resolved.kind == "addr" {
				idx = p.addrIndex(arr, resolved.addr)
			}
			if idx < 0 || idx >= len(arr) {
				return nil, p.syntax("move/copy path missing")
			}
			el := arr[idx]
			ek := jsonKindOf(el)
			if ek == kindScalar {
				return nil, p.syntax("cannot descend through a scalar")
			}
			if err := touch(el); err != nil {
				return nil, err
			}
			if ek == kindArray {
				child, ok := p.canonPtr(el)
				if !ok {
					return nil, p.syntax("move/copy path missing")
				}
				fr := arrFrame(child, "")
				fr.viaIndex = idx
				trail = append(trail, fr)
				node = child
				hold = slotRef{kind: "index", ptr: child, parent: ptr, index: idx}
			} else {
				trail = append(trail, frameForValue(el, "", idx))
				node = el
				hold = slotRef{}
			}
			kind = ek
			continue
		}
		if !last && resolved.kind == "key" {
			if kind == kindArray {
				return nil, p.syntax("cannot descend a key through an array")
			}
			obj, ok := asMap(node)
			if !ok {
				return nil, p.syntax("cannot descend through a scalar")
			}
			child, exists := obj[resolved.key]
			if !exists {
				phantom := map[string]any{}
				creates = append(creates, createSlot{parent: obj, key: resolved.key, value: phantom})
				trail = append(trail, objFrame(phantom, resolved.key))
				node = phantom
				kind = kindObject
				hold = slotRef{}
				continue
			}
			ck := jsonKindOf(child)
			if ck == kindScalar {
				return nil, p.syntax("cannot descend through a scalar")
			}
			if ck == kindArray {
				next := resolveAgainst(segs[i+1], kindArray)
				if next.kind == "key" {
					return nil, p.syntax("cannot descend a key through an array")
				}
				ptr, ok := p.canonPtr(child)
				if !ok {
					return nil, p.syntax("cannot descend a key through an array")
				}
				trail = append(trail, arrFrame(ptr, resolved.key))
				node = ptr
				kind = kindArray
				hold = slotRef{kind: "key", ptr: ptr, obj: obj, key: resolved.key}
				continue
			}
			if err := touch(child); err != nil {
				return nil, err
			}
			trail = append(trail, frameForValue(child, resolved.key, -1))
			node = child
			kind = kindObject
			hold = slotRef{}
			continue
		}
		if resolved.kind == "addr" {
			return nil, p.syntax("move/copy final segment cannot be an address")
		}
		if resolved.kind == "index" {
			if kind != kindArray {
				return nil, p.syntax("index requires an array")
			}
			ptr := hold.ptr
			if ptr == nil {
				var ok bool
				ptr, ok = p.canonPtr(node)
				if !ok {
					return nil, p.syntax("index requires an array")
				}
				hold = slotRef{kind: "root", ptr: ptr}
			}
			if resolved.index > len(*ptr) {
				return nil, p.syntax("move/copy index out of range")
			}
			plan := &movePlan{
				creates:  creates,
				trail:    trail,
				hold:     hold,
				finalArr: ptr,
				mode:     "index",
				index:    resolved.index,
			}
			if src.via.mode == "index" && src.via.arr != nil && sameSliceData(*src.via.arr, *ptr) {
				if resolved.index == src.via.index || resolved.index == src.via.index+1 {
					return nil, p.syntax("move/copy does not change position")
				}
				plan.same = true
			}
			return plan, nil
		}
		if kind == kindArray {
			return nil, p.syntax("cannot descend a key through an array")
		}
		obj, ok := asMap(node)
		if !ok {
			return nil, p.syntax("cannot descend through a scalar")
		}
		if _, exists := obj[resolved.key]; exists {
			return nil, p.syntax("move/copy target exists")
		}
		return &movePlan{
			creates:  creates,
			trail:    trail,
			finalObj: obj,
			mode:     "key",
			key:      resolved.key,
		}, nil
	}
	return nil, p.syntax("move/copy path missing")
}

func (p *parser) commitMove(src sourceRef, plan *movePlan, copy bool) {
	value := src.value
	if copy {
		value = p.cloneForCopy(src.value)
	}
	value = publishArray(value)
	if !copy {
		if src.via.mode == "key" {
			p.removeObjectKey(src.via.obj, src.via.key)
		} else if src.via.arr != nil {
			p.removeElem(src.via.arr, src.via.index)
			src.via.hold.save()
		}
	}
	for _, c := range plan.creates {
		p.writeObjectKey(c.parent, c.key, c.value)
	}
	landed := plan.index
	if !copy && plan.same && src.via.arr != nil {
		if plan.index > src.via.index {
			landed = plan.index - 1
		}
		for i := 1; i < len(plan.trail); i++ {
			parent := plan.trail[i-1]
			if parent.kind != kindArray {
				continue
			}
			elems, ok := frameElems(parent)
			if ok && sameSliceData(elems, *src.via.arr) && plan.trail[i].viaIndex > src.via.index {
				plan.trail[i].viaIndex--
			}
		}
	}
	if plan.mode == "key" {
		p.writeObjectKey(plan.finalObj, plan.key, value)
		if jsonKindOf(value) == kindScalar {
			p.stack = append([]frame(nil), plan.trail...)
		} else {
			p.stack = append(append([]frame(nil), plan.trail...), frameForValue(value, plan.key, -1))
		}
	} else if plan.finalArr != nil {
		_ = p.insertElem(plan.finalArr, landed, value, plan.addr)
		plan.hold.save()
		p.stack = append(append([]frame(nil), plan.trail...), frameForValue(value, "", landed))
	}
	p.broadcastStacks = nil
	p.phase = phaseActive
}

func (p *parser) exactTyped(segs []typedSeg) error {
	plan, err := p.planExact(segs)
	if err != nil {
		return err
	}
	for _, e := range plan.edits {
		switch e.op {
		case "root":
			p.root = e.value
			p.docKind = docObject
			p.fragmentEntries = nil
		case "set":
			p.writeObjectKey(e.obj, e.key, e.value)
		}
	}
	p.broadcastStacks = nil
	p.stack = plan.trail
	p.phase = phaseActive
	return nil
}

func (p *parser) planExact(segs []typedSeg) (exactPlan, error) {
	var edits []treeEdit
	var node any
	var kind nodeKind
	switch p.docKind {
	case docNone:
		first := resolveAgainst(segs[0], kindObject)
		if first.kind == "index" || first.kind == "addr" {
			return exactPlan{}, p.syntax("@ index requires an array")
		}
		created := map[string]any{}
		node = created
		kind = kindObject
		edits = append(edits, treeEdit{op: "root", value: created})
	case docFragment:
		node = p.fragmentEntries
		kind = kindFragment
	case docArray:
		node = p.root
		kind = kindArray
	default:
		node = p.root
		kind = kindObject
	}
	trail := []frame{containerFrame(node, kind)}
	for i, seg := range segs {
		last := i == len(segs)-1
		resolved := resolveAgainst(seg, kind)
		if resolved.kind == "index" || resolved.kind == "addr" {
			if kind != kindArray {
				return exactPlan{}, p.syntax("@ index requires an array")
			}
			arr, ok := readArray(node)
			if !ok {
				return exactPlan{}, p.syntax("@ index requires an array")
			}
			idx := resolved.index
			if resolved.kind == "addr" {
				idx = p.addrIndex(arr, resolved.addr)
			}
			if idx < 0 || idx >= len(arr) {
				if resolved.kind == "addr" {
					return exactPlan{}, p.syntax("address not found")
				}
				return exactPlan{}, p.syntax("@ index out of range")
			}
			el := arr[idx]
			trail = append(trail, frameForValue(el, "", idx))
			node = el
			kind = jsonKindOf(el)
			continue
		}
		if kind == kindArray || kind == kindScalar {
			return exactPlan{}, p.syntax("@path cannot descend by name while Cursor is inside an array")
		}
		obj, ok := asMap(node)
		if !ok {
			return exactPlan{}, p.syntax("@path cannot descend by name while Cursor is inside an array")
		}
		key := resolved.key
		if err := assertName(key, p.lineNo, p.symbolKeys); err != nil {
			return exactPlan{}, err
		}
		existing, exists := obj[key]
		if !exists {
			if !last && nextWantsArraySlot(segs[i+1]) {
				return exactPlan{}, p.syntax("@ index requires an array")
			}
			created := map[string]any{}
			edits = append(edits, treeEdit{op: "set", obj: obj, key: key, value: created})
			trail = append(trail, objFrame(created, key))
			node = created
			kind = kindObject
			continue
		}
		if _, isArr := readArray(existing); isArr {
			if !last && nextWantsArraySlot(segs[i+1]) {
				ptr, _ := p.canonPtr(existing)
				fr := arrFrame(ptr, key)
				trail = append(trail, fr)
				node = ptr
				kind = kindArray
				continue
			}
			if !last {
				created := map[string]any{}
				edits = append(edits, treeEdit{op: "set", obj: obj, key: key, value: created})
				trail = append(trail, objFrame(created, key))
				node = created
				kind = kindObject
				continue
			}
			ptr, _ := p.canonPtr(existing)
			trail = append(trail, arrFrame(ptr, key))
			node = ptr
			kind = kindArray
			continue
		}
		if m, isObj := existing.(map[string]any); isObj && existing != nil {
			trail = append(trail, objFrame(m, key))
			node = m
			kind = kindObject
			continue
		}
		if !last && nextWantsArraySlot(segs[i+1]) {
			return exactPlan{}, p.syntax("@ index requires an array")
		}
		created := map[string]any{}
		edits = append(edits, treeEdit{op: "set", obj: obj, key: key, value: created})
		trail = append(trail, objFrame(created, key))
		node = created
		kind = kindObject
	}
	return exactPlan{edits: edits, trail: trail}, nil
}

func (p *parser) locateTyped(path string, segs []typedSeg) error {
	tree := p.root
	rootKind := kindObject
	if p.docKind == docFragment {
		tree = p.fragmentEntries
		rootKind = kindFragment
	} else if _, ok := readArray(tree); ok {
		rootKind = kindArray
	}
	found, err := p.fuzzyTyped(tree, rootKind, segs, nil)
	if err != nil {
		return err
	}
	if found == nil {
		return p.syntax("=path not found: " + path)
	}
	p.stack = found
	p.phase = phaseActive
	return nil
}

func (p *parser) fuzzyTyped(node any, nk nodeKind, segs []typedSeg, trail []frame) ([]frame, error) {
	if len(segs) == 0 {
		if len(trail) == 0 {
			return nil, nil
		}
		return trail, nil
	}
	head := segs[0]
	rest := segs[1:]
	resolved := resolveAgainst(head, nk)
	if resolved.kind == "index" || resolved.kind == "addr" {
		if nk != kindArray {
			return nil, p.syntax("= index requires an array")
		}
		arr, ok := readArray(node)
		if !ok {
			return nil, p.syntax("= index requires an array")
		}
		idx := resolved.index
		if resolved.kind == "addr" {
			idx = p.addrIndex(arr, resolved.addr)
		}
		if idx < 0 || idx >= len(arr) {
			return nil, p.syntax("= index out of range")
		}
		el := arr[idx]
		base := trailWith(trail, containerFrame(node, kindArray))
		elFrame := frameForValue(el, "", idx)
		if len(rest) == 0 {
			return append(base, elFrame), nil
		}
		ek := jsonKindOf(el)
		if ek == kindScalar {
			return nil, p.syntax("= index requires an array")
		}
		return p.fuzzyTyped(el, ek, rest, append(base, elFrame))
	}
	if nk == kindArray {
		arr, _ := readArray(node)
		fr := containerFrame(node, kindArray)
		for _, el := range arr {
			ek := jsonKindOf(el)
			if ek == kindScalar {
				continue
			}
			hit, err := p.fuzzyTyped(el, ek, segs, trailWith(trail, fr))
			if err != nil {
				return nil, err
			}
			if hit != nil {
				return hit, nil
			}
		}
		return nil, nil
	}
	obj, ok := asMap(node)
	if !ok {
		return nil, nil
	}
	key := resolved.key
	fr := containerFrame(node, nk)
	nextTrail := trailWith(trail, fr)
	if child, exists := obj[key]; exists {
		ck := jsonKindOf(child)
		if len(rest) == 0 {
			if ck == kindObject || ck == kindArray {
				return append(nextTrail, frameForValue(child, key, -1)), nil
			}
			return nextTrail, nil
		}
		if ck == kindObject || ck == kindArray {
			hit, err := p.fuzzyTyped(child, ck, rest, append(append([]frame(nil), nextTrail...), frameForValue(child, key, -1)))
			if err != nil {
				return nil, err
			}
			if hit != nil {
				return hit, nil
			}
		}
	}
	for _, k := range p.objectKeys(obj) {
		child := obj[k]
		ck := jsonKindOf(child)
		if ck != kindObject && ck != kindArray {
			continue
		}
		hit, err := p.fuzzyTyped(child, ck, segs, nextTrail)
		if err != nil {
			return nil, err
		}
		if hit != nil {
			return hit, nil
		}
	}
	return nil, nil
}

func trailWith(trail []frame, fr frame) []frame {
	if len(trail) > 0 {
		last := trail[len(trail)-1]
		if last.kind == fr.kind && sameCursorValue(last.value, fr.value) {
			return trail
		}
	}
	return append(append([]frame(nil), trail...), fr)
}

func (p *parser) broadcastTyped(path string, segs []typedSeg) error {
	tree := p.root
	rootKind := kindObject
	if p.docKind == docFragment {
		tree = p.fragmentEntries
		rootKind = kindFragment
	} else if _, ok := readArray(tree); ok {
		rootKind = kindArray
	}
	var matches [][]frame
	p.collectTyped(tree, rootKind, segs, &matches, nil)
	if len(matches) == 0 {
		return p.syntax("!path no match: " + path)
	}
	p.broadcastStacks = make([][]frame, len(matches))
	for i, m := range matches {
		p.broadcastStacks[i] = append([]frame(nil), m...)
	}
	p.stack = append([]frame(nil), p.broadcastStacks[0]...)
	p.phase = phaseActive
	return nil
}

func (p *parser) collectTyped(node any, nk nodeKind, segs []typedSeg, out *[][]frame, trail []frame) {
	if node == nil || len(segs) == 0 {
		return
	}
	if nk == kindArray {
		arr, ok := readArray(node)
		if !ok {
			return
		}
		fr := containerFrame(node, kindArray)
		head := segs[0]
		headSlot := head.kind == "index" || (head.kind == "quoted" && len(head.text) > 1 && isValidAddress(head.text[1:]))
		if headSlot {
			if hit := p.tryExactTyped(fr, trail, segs); hit != nil {
				*out = append(*out, hit)
			}
		}
		for _, el := range arr {
			ek := jsonKindOf(el)
			if ek == kindScalar {
				continue
			}
			p.collectTyped(el, ek, segs, out, append(append([]frame(nil), trail...), fr))
		}
		return
	}
	obj, ok := asMap(node)
	if !ok {
		return
	}
	fr := containerFrame(node, nk)
	head := segs[0]
	startKey := ""
	keyed := false
	if head.kind == "key" {
		startKey, keyed = head.key, true
	} else if head.kind == "quoted" {
		startKey, keyed = head.text, true
	}
	if keyed {
		if _, exists := obj[startKey]; exists {
			if hit := p.tryExactTyped(fr, trail, segs); hit != nil {
				*out = append(*out, hit)
				for _, k := range p.objectKeys(obj) {
					if k == startKey {
						continue
					}
					child := obj[k]
					ck := jsonKindOf(child)
					if ck == kindScalar {
						continue
					}
					p.collectTyped(child, ck, segs, out, append(append([]frame(nil), trail...), fr))
				}
				return
			}
		}
	}
	for _, k := range p.objectKeys(obj) {
		child := obj[k]
		ck := jsonKindOf(child)
		if ck == kindScalar {
			continue
		}
		p.collectTyped(child, ck, segs, out, append(append([]frame(nil), trail...), fr))
	}
}

func (p *parser) tryExactTyped(parent frame, trail []frame, segs []typedSeg) []frame {
	stack := append(append([]frame(nil), trail...), parent)
	node := parent.value
	kind := parent.kind
	if parent.arr != nil {
		node = parent.arr
	}
	for i, seg := range segs {
		last := i == len(segs)-1
		resolved := resolveAgainst(seg, kind)
		if resolved.kind == "index" || resolved.kind == "addr" {
			if kind != kindArray {
				return nil
			}
			arr, ok := readArray(node)
			if !ok {
				return nil
			}
			idx := resolved.index
			if resolved.kind == "addr" {
				idx = p.addrIndex(arr, resolved.addr)
			}
			if idx < 0 || idx >= len(arr) {
				return nil
			}
			el := arr[idx]
			stack = append(stack, frameForValue(el, "", idx))
			if last {
				return stack
			}
			ek := jsonKindOf(el)
			if ek == kindScalar {
				return nil
			}
			node = el
			kind = ek
			continue
		}
		if kind != kindObject && kind != kindFragment {
			return nil
		}
		obj, ok := asMap(node)
		if !ok {
			return nil
		}
		child, exists := obj[resolved.key]
		if !exists {
			return nil
		}
		ck := jsonKindOf(child)
		if last {
			if ck == kindScalar {
				return nil
			}
			stack = append(stack, frameForValue(child, resolved.key, -1))
			return stack
		}
		if ck == kindScalar {
			return nil
		}
		stack = append(stack, frameForValue(child, resolved.key, -1))
		node = child
		kind = ck
	}
	return stack
}

func (p *parser) deleteTyped(segs []typedSeg) error {
	return p.withCanon(func() error {
		if p.broadcastStacks != nil {
			plans := make([]delPlan, len(p.broadcastStacks))
			for i, st := range p.broadcastStacks {
				if len(st) == 0 {
					plans[i] = delPlan{op: "noop"}
					continue
				}
				cur := st[len(st)-1]
				if cur.kind != kindObject && cur.kind != kindFragment && cur.kind != kindArray {
					plans[i] = delPlan{op: "noop"}
					continue
				}
				node := cur.value
				hold := slotRef{}
				if cur.kind == kindArray {
					if cur.arr != nil {
						node = cur.arr
						hold = slotRef{kind: "root", ptr: cur.arr}
						p.rememberCanon(cur.arr)
					}
				}
				plan, err := p.planDelete(node, cur.kind, hold, segs)
				if err != nil {
					return err
				}
				plans[i] = plan
			}
			for _, plan := range plans {
				if err := p.assertDeletePlan(plan); err != nil {
					return err
				}
			}
			p.applyDeletePlans(plans)
			if len(p.broadcastStacks) > 0 {
				p.stack = append([]frame(nil), p.broadcastStacks[0]...)
			}
			return nil
		}
		if p.docKind == docNone {
			return nil
		}
		if p.docKind == docFragment {
			return p.syntax("&path requires an object document root (fragment root is not allowed)")
		}
		if p.docKind == docArray {
			return p.syntax("&path requires an object document root")
		}
		root, _ := p.root.(map[string]any)
		plan, err := p.planDelete(root, kindObject, slotRef{}, segs)
		if err != nil {
			return err
		}
		if err := p.assertDeletePlan(plan); err != nil {
			return err
		}
		p.applyDeletePlans([]delPlan{plan})
		return nil
	})
}

func (p *parser) planDelete(node any, kind nodeKind, hold slotRef, segs []typedSeg) (delPlan, error) {
	for i := 0; i < len(segs)-1; i++ {
		next, nextKind, nextHold, ok := p.deleteStep(node, kind, hold, segs[i])
		if !ok {
			return delPlan{op: "noop"}, nil
		}
		node, kind, hold = next, nextKind, nextHold
	}
	resolved := resolveAgainst(segs[len(segs)-1], kind)
	if resolved.kind == "key" {
		obj, ok := asMap(node)
		if !ok || (kind != kindObject && kind != kindFragment) {
			return delPlan{op: "noop"}, nil
		}
		val, exists := obj[resolved.key]
		if !exists {
			return delPlan{op: "noop"}, nil
		}
		return delPlan{op: "delKey", obj: obj, key: resolved.key, target: val}, nil
	}
	if kind != kindArray {
		return delPlan{op: "noop"}, nil
	}
	ptr := hold.ptr
	if ptr == nil {
		var ok bool
		ptr, ok = p.canonPtr(node)
		if !ok {
			return delPlan{op: "noop"}, nil
		}
		hold.ptr = ptr
	}
	arr := *ptr
	idx := resolved.index
	if resolved.kind == "addr" {
		idx = p.addrIndex(arr, resolved.addr)
	}
	if idx < 0 || idx >= len(arr) {
		return delPlan{op: "noop"}, nil
	}
	return delPlan{op: "delIndex", arr: ptr, hold: hold, index: idx, target: arr[idx]}, nil
}

func (p *parser) deleteStep(node any, kind nodeKind, hold slotRef, seg typedSeg) (any, nodeKind, slotRef, bool) {
	resolved := resolveAgainst(seg, kind)
	if resolved.kind == "index" || resolved.kind == "addr" {
		if kind != kindArray {
			return nil, "", slotRef{}, false
		}
		ptr := hold.ptr
		if ptr == nil {
			var ok bool
			ptr, ok = p.canonPtr(node)
			if !ok {
				return nil, "", slotRef{}, false
			}
		}
		arr := *ptr
		idx := resolved.index
		if resolved.kind == "addr" {
			idx = p.addrIndex(arr, resolved.addr)
		}
		if idx < 0 || idx >= len(arr) {
			return nil, "", slotRef{}, false
		}
		el := arr[idx]
		ek := jsonKindOf(el)
		if ek == kindScalar {
			return nil, "", slotRef{}, false
		}
		if ek == kindArray {
			child, ok := p.canonPtr(el)
			if !ok {
				return nil, "", slotRef{}, false
			}
			return child, kindArray, slotRef{kind: "index", ptr: child, parent: ptr, index: idx}, true
		}
		return el, kindObject, slotRef{}, true
	}
	if kind != kindObject && kind != kindFragment {
		return nil, "", slotRef{}, false
	}
	obj, ok := asMap(node)
	if !ok {
		return nil, "", slotRef{}, false
	}
	child, exists := obj[resolved.key]
	if !exists {
		return nil, "", slotRef{}, false
	}
	ck := jsonKindOf(child)
	if ck == kindScalar {
		return nil, "", slotRef{}, false
	}
	if ck == kindArray {
		ptr, ok := p.canonPtr(child)
		if !ok {
			return nil, "", slotRef{}, false
		}
		return ptr, kindArray, slotRef{kind: "key", ptr: ptr, obj: obj, key: resolved.key}, true
	}
	return child, kindObject, slotRef{}, true
}

func (p *parser) assertDeletePlan(plan delPlan) error {
	if plan.op == "noop" {
		return nil
	}
	if plan.target != nil {
		if _, isMap := plan.target.(map[string]any); isMap {
			return p.assertDeleteNotOnCursorChain(plan.target)
		}
		if _, ok := readArray(plan.target); ok {
			return p.assertDeleteNotOnCursorChain(plan.target)
		}
	}
	if plan.op != "delIndex" || plan.arr == nil {
		return nil
	}
	stacks := [][]frame{p.stack}
	if p.broadcastStacks != nil {
		stacks = p.broadcastStacks
	}
	for _, st := range stacks {
		for i := 1; i < len(st); i++ {
			if st[i-1].kind != kindArray || st[i].viaIndex != plan.index {
				continue
			}
			elems, ok := frameElems(st[i-1])
			if ok && sameSliceData(elems, *plan.arr) {
				return p.syntax("&path deletes a node on the Cursor chain")
			}
		}
	}
	return nil
}

func (p *parser) applyDeletePlans(plans []delPlan) {
	var dels []delPlan
	for _, plan := range plans {
		if plan.op == "noop" {
			continue
		}
		dup := false
		for _, q := range dels {
			if plan.op == "delKey" && q.op == "delKey" && sameCursorValue(q.obj, plan.obj) && q.key == plan.key {
				dup = true
			}
			if plan.op == "delIndex" && q.op == "delIndex" && q.arr == plan.arr && q.index == plan.index {
				dup = true
			}
		}
		if !dup {
			dels = append(dels, plan)
		}
	}
	sort.SliceStable(dels, func(i, j int) bool {
		a, b := dels[i], dels[j]
		if a.op == "delIndex" && b.op == "delIndex" && a.arr == b.arr {
			return a.index > b.index
		}
		return false
	})
	for _, plan := range dels {
		if plan.op == "delKey" {
			p.forgetObjectOrder(plan.obj[plan.key])
			p.removeObjectKey(plan.obj, plan.key)
			continue
		}
		if plan.index >= 0 && plan.index < len(*plan.arr) {
			p.forgetObjectOrder((*plan.arr)[plan.index])
			p.removeElem(plan.arr, plan.index)
		}
		plan.hold.save()
	}
}
