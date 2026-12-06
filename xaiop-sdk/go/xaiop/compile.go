package xaiop

import (
	"encoding/json"
	"strconv"
	"strings"
)

// OpKind is a line-level operation. Statements and changes reduce to these.
type OpKind string

const (
	OpAppend   OpKind = "append"
	OpInsertAt OpKind = "insert_at"
	OpUpdate   OpKind = "update"
	OpDelete   OpKind = "delete"
	OpRename   OpKind = "rename"
	OpMove     OpKind = "move"
	OpCopy     OpKind = "copy"
	OpSelect   OpKind = "select"
)

// JsonSlot is one JSON scalar. A nil *JsonSlot means the slot is absent.
// Kind "null" is JSON null, which is present.
type JsonSlot struct {
	Kind   string
	Bool   bool
	Number float64
	String string
}

// UnmarshalJSON accepts null, bool, number, or string.
func (s *JsonSlot) UnmarshalJSON(data []byte) error {
	if string(data) == "null" {
		s.Kind = "null"
		return nil
	}
	var v any
	if err := json.Unmarshal(data, &v); err != nil {
		return err
	}
	switch t := v.(type) {
	case bool:
		s.Kind = "bool"
		s.Bool = t
	case float64:
		s.Kind = "number"
		s.Number = t
	case string:
		s.Kind = "string"
		s.String = t
	default:
		return &EncodeError{Message: "scalar slot must be null, boolean, number, or string"}
	}
	return nil
}

func (s JsonSlot) value() (any, error) {
	switch s.Kind {
	case "null":
		return nil, nil
	case "bool":
		return s.Bool, nil
	case "number":
		return s.Number, nil
	case "string":
		return s.String, nil
	default:
		return nil, &EncodeError{Message: "scalar slot must be null, boolean, number, or string"}
	}
}

// Segment is one path segment. A key stays a key. An index is ?n. An address is 'addr.
type Segment struct {
	Kind    string `json:"kind"`
	Key     string `json:"key,omitempty"`
	Index   int    `json:"index,omitempty"`
	Address string `json:"address,omitempty"`
}

// Select is an array selection written after the cursor is on that array.
type Select struct {
	Kind    string   `json:"kind"`
	Index   int      `json:"index,omitempty"`
	Start   int      `json:"start,omitempty"`
	End     int      `json:"end,omitempty"`
	Address string   `json:"address,omitempty"`
	Key     string   `json:"key,omitempty"`
	Value   JsonSlot `json:"value,omitempty"`
}

// Field is one object field. Order is the slice order, not map iteration.
type Field struct {
	Key   string  `json:"key"`
	Value Element `json:"value"`
}

// Element is a payload. Exactly one of Scalar, Object, or Array is set.
// Object fields are an ordered table. A nil slice means that alternative is absent;
// an empty slice is an empty object or array.
type Element struct {
	Scalar *JsonSlot
	Object []Field
	Array  []Element
}

// UnmarshalJSON keeps JSON null distinct from an omitted scalar.
func (e *Element) UnmarshalJSON(data []byte) error {
	var raw map[string]json.RawMessage
	if err := json.Unmarshal(data, &raw); err != nil {
		return err
	}
	if s, ok := raw["scalar"]; ok {
		var slot JsonSlot
		if err := json.Unmarshal(s, &slot); err != nil {
			return err
		}
		e.Scalar = &slot
	}
	if o, ok := raw["object"]; ok && string(o) != "null" {
		e.Object = []Field{}
		if err := json.Unmarshal(o, &e.Object); err != nil {
			return err
		}
	}
	if a, ok := raw["array"]; ok && string(a) != "null" {
		e.Array = []Element{}
		if err := json.Unmarshal(a, &e.Array); err != nil {
			return err
		}
	}
	return nil
}

// Op is one line-level operation.
type Op struct {
	Op      OpKind    `json:"op"`
	Path    []Segment `json:"path,omitempty"`
	To      []Segment `json:"to,omitempty"`
	Select  *Select   `json:"select,omitempty"`
	Address *string   `json:"address,omitempty"`
	Index   *int      `json:"index,omitempty"`
	Old     *string   `json:"old,omitempty"`
	New     *string   `json:"new,omitempty"`
	Value   *Element  `json:"value,omitempty"`
}

// Statement is a structured statement. Verbs reduce to Op before encoding.
type Statement struct {
	Verb    string    `json:"verb"`
	Path    []Segment `json:"path,omitempty"`
	To      []Segment `json:"to,omitempty"`
	Select  *Select   `json:"select,omitempty"`
	Address *string   `json:"address,omitempty"`
	Index   *int      `json:"index,omitempty"`
	Old     *string   `json:"old,omitempty"`
	New     *string   `json:"new,omitempty"`
	Value   *Element  `json:"value,omitempty"`
}

// Change is one ordered change record. Verbs reduce to Op before encoding.
type Change struct {
	Verb    string    `json:"verb"`
	Path    []Segment `json:"path,omitempty"`
	To      []Segment `json:"to,omitempty"`
	Select  *Select   `json:"select,omitempty"`
	Address *string   `json:"address,omitempty"`
	Index   *int      `json:"index,omitempty"`
	Old     *string   `json:"old,omitempty"`
	New     *string   `json:"new,omitempty"`
	Value   *Element  `json:"value,omitempty"`
}

// CompileOptions is the generator option set. SymbolKeys defaults off.
type CompileOptions struct {
	SymbolKeys bool
}

var statementVerb = map[string]OpKind{
	"insert":    OpAppend,
	"insert_at": OpInsertAt,
	"update":    OpUpdate,
	"delete":    OpDelete,
	"rename":    OpRename,
	"move":      OpMove,
	"copy":      OpCopy,
	"select":    OpSelect,
}

var changeVerb = map[string]OpKind{
	"append": OpAppend,
	"insert": OpInsertAt,
	"set":    OpUpdate,
	"delete": OpDelete,
	"rename": OpRename,
	"move":   OpMove,
	"copy":   OpCopy,
}

var usedFields = map[OpKind]map[string]bool{
	OpAppend:   {"path": true, "address": true, "value": true},
	OpInsertAt: {"path": true, "address": true, "value": true, "index": true},
	OpUpdate:   {"path": true, "select": true, "value": true},
	OpDelete:   {"path": true, "select": true},
	OpRename:   {"path": true, "old": true, "new": true},
	OpMove:     {"path": true, "to": true},
	OpCopy:     {"path": true, "to": true},
	OpSelect:   {"path": true, "select": true},
}

// CompileOps writes ordered operations to wire text.
// SELECT and an empty list return an empty string. Other success results
// separate lines with \n and end with exactly one \n.
func CompileOps(ops []Op, opts CompileOptions) (string, error) {
	lines := []string{}
	for i := range ops {
		if err := emitOp(&lines, ops[i], opts.SymbolKeys); err != nil {
			return "", err
		}
	}
	return finishWire(lines), nil
}

// CompileStatement reduces one statement to an Op, then compiles it.
func CompileStatement(statement Statement, opts CompileOptions) (string, error) {
	op, err := statementToOp(statement)
	if err != nil {
		return "", err
	}
	return CompileOps([]Op{op}, opts)
}

// CompileChanges reduces ordered change records to Ops, then compiles them.
func CompileChanges(events []Change, opts CompileOptions) (string, error) {
	ops := make([]Op, len(events))
	for i, event := range events {
		op, err := changeToOp(event)
		if err != nil {
			return "", err
		}
		ops[i] = op
	}
	return CompileOps(ops, opts)
}

// EncodeAbsolute writes a document with a dot before each absolute placement.
// It does not emit +, ~, ^, %, or element addresses. Object keys follow
// OrderedObject insertion order. A plain map is walked in sorted key order
// because Go maps have no insertion order.
func EncodeAbsolute(value any, opts CompileOptions) (string, error) {
	if value == nil {
		return "", &EncodeError{Message: "cannot encode null as a document root"}
	}
	lines := []string{}
	switch v := value.(type) {
	case []any:
		lines = append(lines, "-")
		if err := emitAbsArray(&lines, v, opts.SymbolKeys, nil); err != nil {
			return "", err
		}
		return finishWire(lines), nil
	case *[]any:
		if v == nil {
			return "", &EncodeError{Message: "cannot encode null as a document root"}
		}
		return EncodeAbsolute(*v, opts)
	default:
		obj, keys, ok := compileObject(value)
		if !ok {
			return "", &EncodeError{Message: "object document root requires a plain object (or use an array root)", Path: "$"}
		}
		if err := walkAbsolute(&lines, obj, keys, nil, opts.SymbolKeys, false); err != nil {
			return "", err
		}
		return finishWire(lines), nil
	}
}

func statementToOp(s Statement) (Op, error) {
	kind, ok := statementVerb[s.Verb]
	if !ok {
		return Op{}, &EncodeError{Message: "unknown statement verb: " + s.Verb}
	}
	return Op{
		Op: kind, Path: s.Path, To: s.To, Select: s.Select, Address: s.Address,
		Index: s.Index, Old: s.Old, New: s.New, Value: s.Value,
	}, nil
}

func changeToOp(c Change) (Op, error) {
	kind, ok := changeVerb[c.Verb]
	if !ok {
		return Op{}, &EncodeError{Message: "unknown change verb: " + c.Verb}
	}
	return Op{
		Op: kind, Path: c.Path, To: c.To, Select: c.Select, Address: c.Address,
		Index: c.Index, Old: c.Old, New: c.New, Value: c.Value,
	}, nil
}

func rejectUnused(op Op) error {
	used := usedFields[op.Op]
	if used == nil {
		return &EncodeError{Message: "unknown operation: " + string(op.Op)}
	}
	check := func(name string, set bool) error {
		if set && !used[name] {
			return &EncodeError{Message: string(op.Op) + " does not use " + name}
		}
		return nil
	}
	if err := check("path", op.Path != nil); err != nil {
		return err
	}
	if err := check("to", op.To != nil); err != nil {
		return err
	}
	if err := check("select", op.Select != nil); err != nil {
		return err
	}
	if err := check("address", op.Address != nil); err != nil {
		return err
	}
	if err := check("index", op.Index != nil); err != nil {
		return err
	}
	if err := check("old", op.Old != nil); err != nil {
		return err
	}
	if err := check("new", op.New != nil); err != nil {
		return err
	}
	if err := check("value", op.Value != nil); err != nil {
		return err
	}
	return nil
}

func emitOp(lines *[]string, op Op, symbolKeys bool) error {
	if err := rejectUnused(op); err != nil {
		return err
	}
	switch op.Op {
	case OpAppend:
		return emitAppend(lines, op, symbolKeys)
	case OpInsertAt:
		return emitInsertAt(lines, op, symbolKeys)
	case OpUpdate:
		return emitUpdate(lines, op, symbolKeys)
	case OpDelete:
		return emitDelete(lines, op, symbolKeys)
	case OpRename:
		return emitRename(lines, op, symbolKeys)
	case OpMove:
		return emitTransfer(lines, op, symbolKeys, false)
	case OpCopy:
		return emitTransfer(lines, op, symbolKeys, true)
	case OpSelect:
		return nil
	default:
		return &EncodeError{Message: "unknown operation: " + string(op.Op)}
	}
}

func emitAppend(lines *[]string, op Op, symbolKeys bool) error {
	if op.Value == nil {
		return &EncodeError{Message: "append requires a value"}
	}
	if err := pushNav(lines, op.Path, symbolKeys); err != nil {
		return err
	}
	kind, err := elementKind(op.Value)
	if err != nil {
		return err
	}
	where := pathLabel(op.Path)
	switch kind {
	case "scalar":
		val, err := op.Value.Scalar.value()
		if err != nil {
			return err
		}
		payload, err := scalarPayload(val, where)
		if err != nil {
			return err
		}
		if op.Address != nil {
			addr, err := requireAddress(*op.Address)
			if err != nil {
				return err
			}
			*lines = append(*lines, "'"+addr+" "+payload)
			return nil
		}
		line, err := formatScalarElement(val, where)
		if err != nil {
			return err
		}
		*lines = append(*lines, line)
		return nil
	case "array":
		if op.Address != nil {
			return &EncodeError{Message: "element address is not valid on an appended array"}
		}
		*lines = append(*lines, "-")
		if err := emitElementArray(lines, op.Value.Array, symbolKeys, where); err != nil {
			return err
		}
		*lines = append(*lines, "<")
		return nil
	default:
		if op.Address != nil {
			addr, err := requireAddress(*op.Address)
			if err != nil {
				return err
			}
			*lines = append(*lines, ">'"+addr)
		} else {
			*lines = append(*lines, ">")
		}
		return emitElementFields(lines, op.Value.Object, symbolKeys, where)
	}
}

func emitInsertAt(lines *[]string, op Op, symbolKeys bool) error {
	if op.Index == nil {
		return &EncodeError{Message: "insert_at requires an index"}
	}
	n, err := indexToken(*op.Index, "insert index")
	if err != nil {
		return err
	}
	if op.Value != nil {
		kind, err := elementKind(op.Value)
		if err != nil {
			return err
		}
		if kind == "scalar" {
			return &EncodeError{Message: "+n does not produce a scalar"}
		}
		if kind == "array" {
			return &EncodeError{Message: "+n does not produce an array"}
		}
	}
	if err := pushNav(lines, op.Path, symbolKeys); err != nil {
		return err
	}
	line := "+" + n
	if op.Address != nil {
		addr, err := requireAddress(*op.Address)
		if err != nil {
			return err
		}
		line += "'" + addr
	}
	*lines = append(*lines, line)
	if op.Value != nil {
		return emitElementFields(lines, op.Value.Object, symbolKeys, pathLabel(op.Path))
	}
	return nil
}

func emitUpdate(lines *[]string, op Op, symbolKeys bool) error {
	if op.Value == nil {
		return &EncodeError{Message: "update requires a value"}
	}
	kind, err := elementKind(op.Value)
	if err != nil {
		return err
	}
	if kind != "object" {
		return &EncodeError{Message: "update writes object content lines"}
	}
	if err := pushNav(lines, op.Path, symbolKeys); err != nil {
		return err
	}
	if op.Select != nil {
		line, err := encodeSelect(*op.Select, symbolKeys)
		if err != nil {
			return err
		}
		*lines = append(*lines, line)
	}
	return emitElementFields(lines, op.Value.Object, symbolKeys, pathLabel(op.Path))
}

func emitDelete(lines *[]string, op Op, symbolKeys bool) error {
	if op.Select != nil {
		if err := pushNav(lines, op.Path, symbolKeys); err != nil {
			return err
		}
		line, err := encodeSelect(*op.Select, symbolKeys)
		if err != nil {
			return err
		}
		*lines = append(*lines, line, "&")
		return nil
	}
	if len(op.Path) == 0 {
		return &EncodeError{Message: "delete requires a path or a select"}
	}
	text, err := encodeSegments(op.Path, symbolKeys)
	if err != nil {
		return err
	}
	*lines = append(*lines, "&"+text)
	return nil
}

func emitRename(lines *[]string, op Op, symbolKeys bool) error {
	if op.Old == nil || op.New == nil {
		return &EncodeError{Message: "rename requires old and new keys"}
	}
	where := pathLabel(op.Path)
	if err := assertKey(*op.Old, where, symbolKeys); err != nil {
		return err
	}
	if err := assertKey(*op.New, where, symbolKeys); err != nil {
		return err
	}
	if *op.Old == *op.New {
		return &EncodeError{Message: "rename target is the same label"}
	}
	if err := pushNav(lines, op.Path, symbolKeys); err != nil {
		return err
	}
	*lines = append(*lines, "%"+EncodeWireLabel(*op.Old, symbolKeys)+">"+EncodeWireLabel(*op.New, symbolKeys))
	return nil
}

func emitTransfer(lines *[]string, op Op, symbolKeys bool, copy bool) error {
	verb := "move"
	if copy {
		verb = "copy"
	}
	if len(op.Path) == 0 || len(op.To) == 0 {
		return &EncodeError{Message: verb + " requires path and to"}
	}
	src, err := encodeSegments(op.Path, symbolKeys)
	if err != nil {
		return err
	}
	dst, err := encodeSegments(op.To, symbolKeys)
	if err != nil {
		return err
	}
	head := "~"
	if copy {
		head = "^"
	}
	*lines = append(*lines, head+src+">>"+dst)
	return nil
}

func pushNav(lines *[]string, path []Segment, symbolKeys bool) error {
	if len(path) == 0 {
		return nil
	}
	text, err := encodeSegments(path, symbolKeys)
	if err != nil {
		return err
	}
	*lines = append(*lines, "@"+text)
	return nil
}

func encodeSelect(sel Select, symbolKeys bool) (string, error) {
	switch sel.Kind {
	case "index":
		n, err := indexToken(sel.Index, "select index")
		if err != nil {
			return "", err
		}
		return "?" + n, nil
	case "range":
		start, err := indexToken(sel.Start, "select range start")
		if err != nil {
			return "", err
		}
		end, err := indexToken(sel.End, "select range end")
		if err != nil {
			return "", err
		}
		if sel.Start > sel.End {
			return "", &EncodeError{Message: "select range start is greater than end"}
		}
		return "?" + start + ".." + end, nil
	case "last":
		return "?-1", nil
	case "address":
		addr, err := requireAddress(sel.Address)
		if err != nil {
			return "", err
		}
		return "?'" + addr, nil
	case "field":
		if err := assertKey(sel.Key, "select", symbolKeys); err != nil {
			return "", err
		}
		val, err := sel.Value.value()
		if err != nil {
			return "", err
		}
		line, err := formatContent(EncodeWireLabel(sel.Key, symbolKeys), val, "select")
		if err != nil {
			return "", err
		}
		return "?" + line, nil
	default:
		return "", &EncodeError{Message: "unknown select kind: " + sel.Kind}
	}
}

func emitElementFields(lines *[]string, fields []Field, symbolKeys bool, path string) error {
	for _, field := range fields {
		child := field.Key
		if path != "" && path != "$" {
			child = path + "." + field.Key
		}
		if err := assertKey(field.Key, child, symbolKeys); err != nil {
			return err
		}
		if err := writeKeyedElement(lines, EncodeWireLabel(field.Key, symbolKeys), field.Value, symbolKeys, child); err != nil {
			return err
		}
	}
	return nil
}

func writeKeyedElement(lines *[]string, wireKey string, value Element, symbolKeys bool, path string) error {
	kind, err := elementKind(&value)
	if err != nil {
		return err
	}
	switch kind {
	case "scalar":
		val, err := value.Scalar.value()
		if err != nil {
			return err
		}
		line, err := formatContent(wireKey, val, path)
		if err != nil {
			return err
		}
		*lines = append(*lines, line)
		return nil
	case "array":
		*lines = append(*lines, ">"+wireKey+"-")
		if err := emitElementArray(lines, value.Array, symbolKeys, path); err != nil {
			return err
		}
		*lines = append(*lines, "<")
		return nil
	default:
		*lines = append(*lines, ">"+wireKey)
		if err := emitElementFields(lines, value.Object, symbolKeys, path); err != nil {
			return err
		}
		*lines = append(*lines, "<")
		return nil
	}
}

func emitElementArray(lines *[]string, elements []Element, symbolKeys bool, path string) error {
	for i, el := range elements {
		child := path + "[" + strconv.Itoa(i) + "]"
		kind, err := elementKind(&el)
		if err != nil {
			return err
		}
		switch kind {
		case "scalar":
			val, err := el.Scalar.value()
			if err != nil {
				return err
			}
			line, err := formatScalarElement(val, child)
			if err != nil {
				return err
			}
			*lines = append(*lines, line)
		case "array":
			*lines = append(*lines, "-")
			if err := emitElementArray(lines, el.Array, symbolKeys, child); err != nil {
				return err
			}
			*lines = append(*lines, "<")
		default:
			*lines = append(*lines, ">")
			if err := emitElementFields(lines, el.Object, symbolKeys, child); err != nil {
				return err
			}
			*lines = append(*lines, "<")
		}
	}
	return nil
}

func walkAbsolute(lines *[]string, obj map[string]any, keys []string, path []string, symbolKeys bool, inside bool) error {
	for _, key := range keys {
		val, ok := obj[key]
		if !ok {
			continue
		}
		childSegs := append(append([]string{}, path...), key)
		childPath := formatCompilePath(childSegs)
		if err := assertKey(key, childPath, symbolKeys); err != nil {
			return err
		}
		wireKey := EncodeWireLabel(key, symbolKeys)
		if isCompileScalar(val) {
			if !inside {
				*lines = append(*lines, ".")
				if len(path) > 0 {
					*lines = append(*lines, "@"+encodeAbsKeys(path, symbolKeys))
				}
			}
			line, err := formatContent(wireKey, val, childPath)
			if err != nil {
				return err
			}
			*lines = append(*lines, line)
			inside = len(path) > 0
			continue
		}
		if nested, nestedKeys, ok := compileObject(val); ok {
			*lines = append(*lines, ".")
			*lines = append(*lines, "@"+encodeAbsKeys(childSegs, symbolKeys))
			if err := walkAbsolute(lines, nested, nestedKeys, childSegs, symbolKeys, true); err != nil {
				return err
			}
			inside = false
			continue
		}
		if arr, ok := val.([]any); ok {
			if !inside {
				*lines = append(*lines, ".")
				if len(path) > 0 {
					*lines = append(*lines, "@"+encodeAbsKeys(path, symbolKeys))
				}
			}
			*lines = append(*lines, ">"+wireKey+"-")
			if err := emitAbsArray(lines, arr, symbolKeys, childSegs); err != nil {
				return err
			}
			*lines = append(*lines, "<")
			inside = len(path) > 0
			continue
		}
		return &EncodeError{Message: "unsupported value type: " + typeName(val), Path: childPath}
	}
	return nil
}

func emitAbsArray(lines *[]string, arr []any, symbolKeys bool, segs []string) error {
	for i, el := range arr {
		elSegs := append(append([]string{}, segs...), strconv.Itoa(i))
		elPath := formatCompilePath(append(append([]string{}, segs...), "#"+strconv.Itoa(i)))
		// Index segments render as [n], matching formatJsonPath.
		elPath = formatCompileIndexed(segs, i)
		if isCompileScalar(el) {
			line, err := formatScalarElement(el, elPath)
			if err != nil {
				return err
			}
			*lines = append(*lines, line)
			continue
		}
		if sub, ok := el.([]any); ok {
			*lines = append(*lines, "-")
			if err := emitAbsArray(lines, sub, symbolKeys, append(segs, strconv.Itoa(i))); err != nil {
				return err
			}
			*lines = append(*lines, "<")
			continue
		}
		if obj, keys, ok := compileObject(el); ok {
			*lines = append(*lines, ">")
			if err := emitAbsFields(lines, obj, keys, symbolKeys, elSegs); err != nil {
				return err
			}
			*lines = append(*lines, "<")
			continue
		}
		return &EncodeError{Message: "unsupported value type: " + typeName(el), Path: elPath}
	}
	return nil
}

func emitAbsFields(lines *[]string, obj map[string]any, keys []string, symbolKeys bool, segs []string) error {
	for _, key := range keys {
		val, ok := obj[key]
		if !ok {
			continue
		}
		child := append(append([]string{}, segs...), key)
		childPath := formatCompilePath(child)
		if err := assertKey(key, childPath, symbolKeys); err != nil {
			return err
		}
		wireKey := EncodeWireLabel(key, symbolKeys)
		if isCompileScalar(val) {
			line, err := formatContent(wireKey, val, childPath)
			if err != nil {
				return err
			}
			*lines = append(*lines, line)
			continue
		}
		if arr, ok := val.([]any); ok {
			*lines = append(*lines, ">"+wireKey+"-")
			if err := emitAbsArray(lines, arr, symbolKeys, child); err != nil {
				return err
			}
			*lines = append(*lines, "<")
			continue
		}
		if nested, nestedKeys, ok := compileObject(val); ok {
			*lines = append(*lines, ">"+wireKey)
			if err := emitAbsFields(lines, nested, nestedKeys, symbolKeys, child); err != nil {
				return err
			}
			*lines = append(*lines, "<")
			continue
		}
		return &EncodeError{Message: "unsupported value type: " + typeName(val), Path: childPath}
	}
	return nil
}

func compileObject(v any) (map[string]any, []string, bool) {
	switch o := v.(type) {
	case *OrderedObject:
		if o == nil {
			return nil, nil, false
		}
		return o.Vals, append([]string(nil), o.Keys...), true
	case OrderedObject:
		return o.Vals, append([]string(nil), o.Keys...), true
	case map[string]any:
		keys := make([]string, 0, len(o))
		for k := range o {
			keys = append(keys, k)
		}
		// Sorted, not map iteration order.
		sortStrings(keys)
		return o, keys, true
	default:
		return nil, nil, false
	}
}

func sortStrings(keys []string) {
	for i := 1; i < len(keys); i++ {
		j := i
		for j > 0 && keys[j] < keys[j-1] {
			keys[j], keys[j-1] = keys[j-1], keys[j]
			j--
		}
	}
}

func isCompileScalar(v any) bool {
	switch v.(type) {
	case nil, bool, string, float64, int, int64, json.Number:
		return true
	default:
		return false
	}
}

func encodeSegments(segs []Segment, symbolKeys bool) (string, error) {
	out := make([]string, len(segs))
	for i, seg := range segs {
		text, err := encodeSegment(seg, symbolKeys, "path["+strconv.Itoa(i)+"]")
		if err != nil {
			return "", err
		}
		out[i] = text
	}
	return strings.Join(out, ">"), nil
}

func encodeSegment(seg Segment, symbolKeys bool, where string) (string, error) {
	switch seg.Kind {
	case "key":
		if err := assertKey(seg.Key, where, symbolKeys); err != nil {
			return "", err
		}
		return EncodeWireLabel(seg.Key, symbolKeys), nil
	case "index":
		n, err := indexToken(seg.Index, "path index")
		if err != nil {
			return "", err
		}
		return "?" + n, nil
	case "address":
		addr, err := requireAddress(seg.Address)
		if err != nil {
			return "", err
		}
		return "'" + addr, nil
	default:
		return "", &EncodeError{Message: "unknown path segment kind: " + seg.Kind, Path: where}
	}
}

func encodeAbsKeys(keys []string, symbolKeys bool) string {
	out := make([]string, len(keys))
	for i, key := range keys {
		out[i] = EncodeWireLabel(key, symbolKeys)
	}
	return strings.Join(out, ">")
}

func formatCompilePath(segs []string) string {
	if len(segs) == 0 {
		return "$"
	}
	return strings.Join(segs, ".")
}

func formatCompileIndexed(segs []string, index int) string {
	base := formatCompilePath(segs)
	if base == "$" {
		base = ""
	}
	return base + "[" + strconv.Itoa(index) + "]"
}

func pathLabel(path []Segment) string {
	if len(path) == 0 {
		return "$"
	}
	var b strings.Builder
	for i, seg := range path {
		switch seg.Kind {
		case "key":
			if i > 0 {
				b.WriteByte('.')
			}
			b.WriteString(seg.Key)
		case "index":
			b.WriteByte('[')
			b.WriteString(strconv.Itoa(seg.Index))
			b.WriteByte(']')
		case "address":
			if i > 0 {
				b.WriteByte('.')
			}
			b.WriteByte('\'')
			b.WriteString(seg.Address)
		default:
			return "$"
		}
	}
	if b.Len() == 0 {
		return "$"
	}
	return b.String()
}

func elementKind(value *Element) (string, error) {
	if value == nil {
		return "", &EncodeError{Message: "value must be {scalar}, {object}, or {array}"}
	}
	n := 0
	kind := ""
	if value.Scalar != nil {
		n++
		kind = "scalar"
	}
	if value.Object != nil {
		n++
		kind = "object"
	}
	if value.Array != nil {
		n++
		kind = "array"
	}
	if n != 1 {
		return "", &EncodeError{Message: "value must be exactly one of {scalar}, {object}, or {array}"}
	}
	if kind == "scalar" {
		if _, err := value.Scalar.value(); err != nil {
			return "", err
		}
	}
	return kind, nil
}

func scalarPayload(value any, path string) (string, error) {
	line, err := formatScalarElement(value, path)
	if err != nil {
		return "", err
	}
	if len(line) == 0 || line[0] != ':' {
		return "", &EncodeError{Message: "cannot format scalar", Path: path}
	}
	return line[1:], nil
}

func indexToken(n int, what string) (string, error) {
	if n < 0 {
		return "", &EncodeError{Message: what + " must be a non-negative integer"}
	}
	return strconv.Itoa(n), nil
}

func requireAddress(addr string) (string, error) {
	if !isValidAddress(addr) {
		return "", &EncodeError{Message: "invalid element address: " + strconv.Quote(addr)}
	}
	return addr, nil
}

func finishWire(lines []string) string {
	if len(lines) == 0 {
		return ""
	}
	return strings.Join(lines, "\n") + "\n"
}
