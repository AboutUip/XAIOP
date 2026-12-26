package xaiop

import "strings"

type selectorDataNode struct {
	kind   nodeKind
	plan   *selectorPlan
	fields map[string]any
	dense  []any // non-nil when this whole array is covered by a subscription
	sparse map[int]any
	length int
}

type selectorCursor struct {
	kind    nodeKind
	node    *selectorDataNode
	covered bool // an active subscription wants the entire subtree
}

// selectorData keeps named container shape for ordinary @ reentry. An
// unselected anonymous array element only needs a count and temporary cursor.
type selectorData struct {
	plan       *selectorPlan
	symbolKeys bool
	root       *selectorDataNode
	fragment   bool
	stack      []selectorCursor
	target     *selectorDataNode
	key        any
}

func newSelectorDataNode(kind nodeKind, plan *selectorPlan, covered bool) *selectorDataNode {
	node := &selectorDataNode{kind: kind, plan: plan}
	if kind == kindArray && (covered || plan.wantsValue()) {
		node.dense = []any{}
	}
	return node
}

func (p *selectorPlan) wantsValue() bool { return p != nil && p.direct > 0 }
func (p *selectorPlan) wanted() bool     { return p != nil && p.active > 0 }

func (n *selectorDataNode) entry(part any) (any, bool) {
	switch key := part.(type) {
	case string:
		value, exists := n.fields[key]
		return value, exists
	case int:
		if n.dense == nil {
			value, exists := n.sparse[key]
			return value, exists
		}
		if key < len(n.dense) {
			return n.dense[key], true
		}
	}
	return nil, false
}

func (n *selectorDataNode) demand(part any) *selectorPlan {
	if n.plan != nil {
		switch key := part.(type) {
		case string:
			return n.plan.keys[key]
		case int:
			return n.plan.indexes[key]
		}
	}
	return nil
}

func (n *selectorDataNode) setField(key string, value any) {
	if n.fields == nil {
		n.fields = make(map[string]any)
	}
	n.fields[key] = value
}

func (n *selectorDataNode) setItem(index int, value any) {
	if n.dense != nil {
		// Each covered array slot is written once, in wire order.
		n.dense = append(n.dense, value)
		return
	}
	if n.sparse == nil {
		n.sparse = make(map[int]any)
	}
	n.sparse[index] = value
}

func (d *selectorData) read(path SelectorPath) (any, bool) {
	if d.root == nil {
		if len(path) == 0 {
			return map[string]any{}, true
		}
		return nil, false
	}
	var value any = d.root
	for _, part := range path {
		node, ok := value.(*selectorDataNode)
		if !ok {
			return nil, false
		}
		var exists bool
		value, exists = node.entry(part)
		if !exists {
			return nil, false
		}
	}
	return value, true
}

func selectorSnapshot(value any) any {
	node, ok := value.(*selectorDataNode)
	if !ok {
		return CloneJSON(value)
	}
	if node.kind == kindArray {
		out := make([]any, len(node.dense))
		for index, entry := range node.dense {
			out[index] = selectorSnapshot(entry)
		}
		return out
	}
	out := make(map[string]any, len(node.fields))
	for key, entry := range node.fields {
		out[key] = selectorSnapshot(entry)
	}
	return out
}

// prune drops payload no remaining subscription can reach. Named containers
// stay reenterable; array positions keep their original length but lose slots.
func (n *selectorDataNode) prune() {
	if n.plan.wantsValue() {
		return
	}
	if n.kind == kindArray {
		var keep map[int]any
		if n.plan.wanted() {
			for index, demand := range n.plan.indexes {
				if !demand.wanted() {
					continue
				}
				entry, exists := n.entry(index)
				if child, ok := entry.(*selectorDataNode); ok {
					child.prune()
				} else if !exists || !demand.wantsValue() {
					continue
				}
				if keep == nil {
					keep = make(map[int]any)
				}
				keep[index] = entry
			}
		}
		n.dense, n.sparse = nil, keep
		return
	}
	previousSize := len(n.fields)
	for key, value := range n.fields {
		if child, ok := value.(*selectorDataNode); ok {
			child.prune()
		} else if !n.demand(key).wantsValue() {
			delete(n.fields, key)
		}
	}
	if len(n.fields) == 0 {
		n.fields = nil
	} else if len(n.fields) < previousSize/2 {
		// Deleting map entries doesn't release the old backing storage.
		keep := make(map[string]any, len(n.fields))
		for key, value := range n.fields {
			keep[key] = value
		}
		n.fields = keep
	}
}

func (d *selectorData) release(path SelectorPath) {
	node := d.root
	if node == nil {
		return
	}
	for _, part := range path {
		if node.plan.wantsValue() {
			return
		}
		if node.dense != nil {
			node.prune()
			return
		}
		entry, exists := node.entry(part)
		if !exists {
			return
		}
		child, container := entry.(*selectorDataNode)
		demand := node.demand(part)
		if index, ok := part.(int); ok && (!demand.wanted() || !container && !demand.wantsValue()) {
			delete(node.sparse, index)
			return
		}
		if !container {
			if key, ok := part.(string); ok && !demand.wantsValue() {
				delete(node.fields, key)
			}
			return
		}
		node = child
	}
	node.prune()
}

func beginSelectorContent[C selectorChunk](d *selectorData, key C, line int) (bool, error) {
	if d.root == nil {
		d.openRoot(kindObject, true)
	}
	cur := d.stack[len(d.stack)-1]
	node, covered := cur.node, cur.covered
	if d.symbolKeys && len(key) != 0 && key[0] == 0x1f {
		key = key[1:]
	}
	if len(key) == 0 && cur.kind != kindArray {
		return false, &SyntaxError{Message: ":value scalar Content is only valid at array level", Line: line}
	}
	if node == nil {
		return false, nil
	}
	if cur.kind == kindArray {
		index := node.length
		node.length++
		var demand *selectorPlan
		if node.plan != nil {
			demand = node.plan.indexes[index]
		}
		if !covered && !demand.wanted() {
			return false, nil
		}
		if len(key) == 0 {
			if covered || demand.wantsValue() {
				d.target, d.key = node, index
				return true, nil
			}
			return false, nil
		}
		child := newSelectorDataNode(kindObject, demand, covered)
		node.setItem(index, child)
		node, covered = child, covered || demand.wantsValue()
	}
	if !covered && (node.plan == nil || !node.plan.keys[string(key)].wantsValue()) {
		// A scalar overwrite removes a named container, even if its value is
		// unselected, because later @ must observe the change in shape.
		delete(node.fields, string(key))
		return false, nil
	}
	d.target, d.key = node, string(key)
	return true, nil
}

func (d *selectorData) endContent(body string, line int) error {
	value, err := parseValue(body, line)
	if err != nil {
		return err
	}
	if index, ok := d.key.(int); ok {
		d.target.setItem(index, value)
	} else {
		d.target.setField(d.key.(string), value)
	}
	d.target, d.key = nil, nil
	return nil
}

func (d *selectorData) cursorLine(text string, line int) error {
	if text == "" {
		return &SyntaxError{Message: "empty line is a Content syntax error", Line: line}
	}
	switch text[0] {
	case '<':
		if len(text) == 1 {
			return d.pop(line)
		}
		name := DecodeWireLabel(text[1:], d.symbolKeys)
		if err := assertName(name, line, d.symbolKeys); err != nil {
			return err
		}
		if err := d.pop(line); err != nil {
			return err
		}
		return d.named(name, kindObject, line)
	case '@':
		return d.exact(text[1:], line)
	case '>':
		if text == ">" {
			return d.anonymous(kindObject, line)
		}
		return d.namedLine(text[1:], line)
	case '-':
		if text == "-" {
			return d.anonymous(kindArray, line)
		}
	case '=', '!', '?', '&', '+', '~', '^', '%', '\'':
		return selectorUnsupported(text[:1], line)
	}
	return &SyntaxError{Message: "Bare Label or unknown line form: " + repr(text), Line: line}
}

func selectorUnsupported(operator string, line int) *SelectorError {
	return &SelectorError{
		Code: "unsupported-operator", Message: operator + ` requires operators: "all"`,
		SelectionContext: SelectionContext{Line: line},
	}
}

func (d *selectorData) exact(path string, line int) error {
	if pathHasTypedSegment(path, d.symbolKeys) {
		return selectorUnsupported("typed @ path", line)
	}
	keys, err := splitPathSegments(path, line, "@", d.symbolKeys)
	if err != nil {
		return err
	}
	if d.root == nil {
		d.openRoot(kindObject, false)
	} else {
		d.reset()
	}
	for index, key := range keys {
		parent := d.stack[len(d.stack)-1].node
		kind := kindObject
		// A final named array is reentered; an intermediate one becomes an object.
		if index == len(keys)-1 {
			if existing, ok := parent.fields[key].(*selectorDataNode); ok {
				kind = existing.kind
			}
		}
		if err := d.named(key, kind, line); err != nil {
			return err
		}
	}
	return nil
}

func (d *selectorData) namedLine(name string, line int) error {
	if len(name) > 1 && name[len(name)-1] == '-' {
		key := DecodeWireLabel(name[:len(name)-1], d.symbolKeys)
		if err := assertName(key, line, d.symbolKeys); err != nil {
			return err
		}
		return d.named(key, kindArray, line)
	}
	if !strings.Contains(name, ">") {
		if name[0] == '\'' && len(d.stack) != 0 && d.stack[len(d.stack)-1].kind == kindArray {
			return selectorUnsupported("addressed >", line)
		}
		key := DecodeWireLabel(name, d.symbolKeys)
		if err := assertName(key, line, d.symbolKeys); err != nil {
			return err
		}
		return d.named(key, kindObject, line)
	}
	keys, err := splitPathSegments(name, line, ">", d.symbolKeys)
	if err != nil {
		return err
	}
	for _, key := range keys {
		if err := d.named(key, kindObject, line); err != nil {
			return err
		}
	}
	return nil
}

func (d *selectorData) openRoot(kind nodeKind, fragment bool) {
	d.root = newSelectorDataNode(kind, d.plan, false)
	d.fragment = fragment
	d.reset()
}

func (d *selectorData) reset() {
	clear(d.stack)
	d.stack = d.stack[:0]
	if d.root != nil {
		d.enter(d.root.kind, d.root, false)
	}
}

func (d *selectorData) enter(kind nodeKind, node *selectorDataNode, covered bool) {
	d.stack = append(d.stack, selectorCursor{kind: kind, node: node, covered: covered || node != nil && node.plan.wantsValue()})
}

func (d *selectorData) pop(line int) error {
	last := len(d.stack) - 1
	if last < 1 {
		return &SyntaxError{Message: "< at Root is illegal", Line: line}
	}
	d.stack[last] = selectorCursor{}
	d.stack = d.stack[:last]
	return nil
}

func (d *selectorData) named(key string, kind nodeKind, line int) error {
	if d.root == nil {
		d.openRoot(kindObject, true)
	}
	cur := d.stack[len(d.stack)-1]
	if cur.kind == kindArray {
		return &SyntaxError{Message: "cannot enter a named child from an array Cursor", Line: line}
	}
	var child *selectorDataNode
	if cur.node != nil {
		child, _ = cur.node.fields[key].(*selectorDataNode)
		if child == nil || child.kind != kind {
			child = newSelectorDataNode(kind, cur.node.demand(key), cur.covered)
			cur.node.setField(key, child)
		}
	}
	d.enter(kind, child, cur.covered)
	return nil
}

func (d *selectorData) anonymous(kind nodeKind, line int) error {
	if d.root == nil {
		d.openRoot(kind, false)
		return nil
	}
	cur := d.stack[len(d.stack)-1]
	if d.fragment || cur.kind == kindObject && kind == kindArray {
		return &SyntaxError{Message: "cannot open anonymous " + string(kind) + " at this Cursor", Line: line}
	}
	if cur.kind == kindArray {
		var child *selectorDataNode
		if node := cur.node; node != nil {
			index := node.length
			node.length++
			demand := node.demand(index)
			if cur.covered || demand.wanted() {
				child = newSelectorDataNode(kind, demand, cur.covered)
				node.setItem(index, child)
			}
		}
		d.enter(kind, child, cur.covered)
	}
	return nil
}
