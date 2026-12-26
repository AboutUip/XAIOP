package xaiop

import (
	"fmt"
	"math"
	"slices"
	"strings"

	"github.com/AboutUip/XAIOP/xaiop-sdk/go/xaiop/types"
)

const (
	SelectorOperatorsAll  = "all"
	SelectorOperatorsData = "data"
	SelectorTakeAll       = "all"
	SelectorTakeFirst     = "first"
	SelectorVerify        = "verify"
	SelectorBoundaryDot   = "dot"
	SelectorBoundaryEOF   = "eof"
)

// SelectorOptions configures a strict XAIOP document consumer.
type SelectorOptions struct {
	Operators  string // all (default) or data
	SymbolKeys bool
}

// SelectorPath contains exact string keys and non-negative int array indexes.
// An empty or nil path selects the root.
type SelectorPath []any

// SelectionContext identifies the subscription and its phase boundary.
type SelectionContext struct {
	Path     SelectorPath
	Phase    int
	Line     int
	Boundary string
}

// SubscriptionOptions configures synchronous handlers. A handler may return an
// error; OnError can handle subscription errors by returning nil.
type SubscriptionOptions struct {
	Type      any // type surface, types.TYPE entry, or non-empty union ([]any or []string)
	Take      string
	Constant  string
	Map       func(value any, ctx SelectionContext) (any, error)
	OnValue   func(value any, ctx SelectionContext) error
	OnMissing func(ctx SelectionContext) error
	OnError   func(err *SelectorError) error
}

// SelectorError is a selection, handler, UTF-8, operator, or lifecycle error.
// Phase and Path are set for subscription errors. Cause wraps handler failures.
type SelectorError struct {
	Code    string
	Message string
	SelectionContext
	Cause error
}

func (e *SelectorError) Error() string { return fmt.Sprintf("line %d: %s", e.Line, e.Message) }
func (e *SelectorError) Unwrap() error { return e.Cause }

type selectorPlan struct {
	direct, active int
	keys           map[string]*selectorPlan
	indexes        map[int]*selectorPlan
}

type selectorSubscription struct {
	path     SelectorPath
	plan     []*selectorPlan
	opts     SubscriptionOptions
	match    func(any) bool
	baseline any
	present  bool
	done     bool
}

// XaiopSelector delivers exact paths at phase boundaries. Use NewXaiopSelector
// to construct it. The caller must serialize calls; handlers must not reenter it.
type XaiopSelector struct {
	live *LiveParser
	data *selectorData
	plan selectorPlan
	subs []*selectorSubscription

	input  selectorInput
	busy   bool
	closed bool
	line   int
	phase  int
	dirty  bool

	state     selectorLineState
	started   bool
	emptyLine bool
	skipLF    bool
	holdSlash bool
	parts     strings.Builder
	utf8Tail  [4]byte
	utf8Len   int
}

// NewXaiopSelector constructs a selector. The default uses the full LiveParser.
func NewXaiopSelector(opts SelectorOptions) (*XaiopSelector, error) {
	s := &XaiopSelector{}
	switch opts.Operators {
	case "", SelectorOperatorsAll:
		s.live = NewLiveParserWithOptions(ParseOptions{SymbolKeys: opts.SymbolKeys})
		s.live.p.objectOrder = make(map[uintptr][]string)
	case SelectorOperatorsData:
		s.data = &selectorData{plan: &s.plan, symbolKeys: opts.SymbolKeys}
	default:
		return nil, fmt.Errorf("selector operators must be all or data")
	}
	return s, nil
}

// Subscribe adds a path before the first nonempty Push or PushBytes call.
func (s *XaiopSelector) Subscribe(path SelectorPath, opts SubscriptionOptions) error {
	if err := s.guard(); err != nil {
		return err
	}
	if s.input != 0 {
		return fmt.Errorf("register subscriptions before feeding the stream")
	}
	for _, part := range path {
		switch v := part.(type) {
		case string:
			continue
		case int:
			if v >= 0 && uint64(v) <= 1<<53-1 {
				continue
			}
		}
		return fmt.Errorf("subscription path segments must be strings or non-negative safe int indexes")
	}
	if opts.Take != "" && opts.Take != SelectorTakeAll && opts.Take != SelectorTakeFirst {
		return fmt.Errorf("subscription take must be all or first")
	}
	if opts.Constant != "" && opts.Constant != SelectorVerify {
		return fmt.Errorf("subscription constant must be verify")
	}
	if opts.Constant != "" && opts.Take == SelectorTakeFirst {
		return fmt.Errorf("constant cannot verify a subscription with take: first")
	}
	if opts.OnValue == nil {
		return fmt.Errorf("subscription requires OnValue")
	}
	match, err := selectorTypeMatcher(opts.Type)
	if err != nil {
		return err
	}
	path = slices.Clone(path)
	var plan []*selectorPlan
	if s.data != nil {
		plan = make([]*selectorPlan, 1, len(path)+1)
		plan[0] = &s.plan
		for _, part := range path {
			plan = append(plan, plan[len(plan)-1].ensureChild(part))
		}
		plan[len(plan)-1].direct++
		for _, step := range plan {
			step.active++
		}
	}
	opts.Type = nil // the compiled matcher owns the normalized type
	s.subs = append(s.subs, &selectorSubscription{path: path, plan: plan, opts: opts, match: match})
	return nil
}

func (p *selectorPlan) ensureChild(part any) *selectorPlan {
	switch key := part.(type) {
	case string:
		if child := p.keys[key]; child != nil {
			return child
		}
		if p.keys == nil {
			p.keys = make(map[string]*selectorPlan)
		}
		child := &selectorPlan{}
		p.keys[key] = child
		return child
	default:
		index := part.(int)
		if child := p.indexes[index]; child != nil {
			return child
		}
		if p.indexes == nil {
			p.indexes = make(map[int]*selectorPlan)
		}
		child := &selectorPlan{}
		p.indexes[index] = child
		return child
	}
}

func (s *XaiopSelector) guard() error {
	ctx := SelectionContext{Line: s.line}
	if s.busy {
		return &SelectorError{Code: "busy", Message: "reentrant selector call", SelectionContext: ctx}
	}
	if s.closed {
		return &SelectorError{Code: "closed", Message: "selector is closed", SelectionContext: ctx}
	}
	if s.live == nil && s.data == nil {
		return fmt.Errorf("use NewXaiopSelector to initialize a selector")
	}
	return nil
}

func (s *XaiopSelector) close() {
	s.closed = true
	s.live = nil
	s.data = nil
	s.plan = selectorPlan{}
	s.subs = nil
	s.parts.Reset()
}

func (s *XaiopSelector) publish(boundary string) error {
	s.phase++
	if len(s.subs) == 0 {
		return nil
	}
	var root any
	if s.live != nil {
		var err error
		root, err = s.live.Value()
		if err != nil {
			return err
		}
		if fragment, ok := root.(*Fragment); ok {
			root = fragment.Entries
		}
	}
	retired := false
	for _, sub := range s.subs {
		var raw any
		var exists bool
		if s.data != nil {
			raw, exists = s.data.read(sub.path)
		} else {
			raw, exists = selectorLookup(root, sub.path)
		}
		if !exists && !sub.present {
			continue
		}
		ctx := SelectionContext{Path: sub.path, Phase: s.phase, Line: s.line, Boundary: boundary}
		if err := sub.deliver(raw, exists, ctx); err != nil {
			if sub.opts.OnError == nil {
				return err
			}
			if err := selectorInvoke("onError", ctx, func() error { return sub.opts.OnError(err) }); err != nil {
				return err
			}
			continue
		}
		if exists && sub.opts.Take == SelectorTakeFirst {
			sub.done = true
			retired = true
		}
	}
	if retired {
		s.retire()
	}
	return nil
}

func (s *XaiopSelector) retire() {
	if s.data != nil {
		// Update all demand before pruning, even when subscriptions overlap.
		for _, sub := range s.subs {
			if sub.done {
				sub.plan[len(sub.plan)-1].direct--
				for _, step := range sub.plan {
					step.active--
				}
			}
		}
		for _, sub := range s.subs {
			if sub.done {
				s.data.release(sub.path)
			}
		}
	}
	s.subs = slices.DeleteFunc(s.subs, func(sub *selectorSubscription) bool { return sub.done })
}

func selectorLookup(root any, path SelectorPath) (any, bool) {
	value := root
	for _, step := range path {
		switch key := step.(type) {
		case string:
			obj, _ := value.(map[string]any)
			var exists bool
			value, exists = obj[key]
			if !exists {
				return nil, false
			}
		case int:
			arr, ok := readArray(value)
			if !ok || key >= len(arr) {
				return nil, false
			}
			value = arr[key]
		}
	}
	return value, true
}

func (sub *selectorSubscription) deliver(raw any, exists bool, ctx SelectionContext) *SelectorError {
	opts := sub.opts
	if !exists {
		if opts.Constant == SelectorVerify {
			return selectorFailure("constant", "constant value disappeared", ctx, nil)
		}
		sub.present = false
		if opts.OnMissing != nil {
			return selectorInvoke("onMissing", ctx, func() error { return opts.OnMissing(copySelectionContext(ctx)) })
		}
		return nil
	}
	if sub.match != nil && !sub.match(raw) {
		return selectorFailure("type", "value does not match subscription type", ctx, nil)
	}
	// Materialize only this subscription's subtree and isolate it from the
	// live parser, constant baseline, and other handlers.
	value := selectorSnapshot(raw)
	if opts.Constant == SelectorVerify {
		if !sub.present {
			sub.baseline = CloneJSON(value)
		} else if !selectorSameValue(sub.baseline, value) {
			return selectorFailure("constant", "constant value changed", ctx, nil)
		}
	}
	sub.present = true
	if opts.Map != nil {
		if err := selectorInvoke("map", ctx, func() error {
			var err error
			value, err = opts.Map(value, copySelectionContext(ctx))
			return err
		}); err != nil {
			return err
		}
	}
	return selectorInvoke("onValue", ctx, func() error { return opts.OnValue(value, copySelectionContext(ctx)) })
}

func copySelectionContext(ctx SelectionContext) SelectionContext {
	ctx.Path = slices.Clone(ctx.Path)
	return ctx
}

func selectorFailure(code, message string, ctx SelectionContext, cause error) *SelectorError {
	return &SelectorError{Code: code, Message: message, SelectionContext: copySelectionContext(ctx), Cause: cause}
}

func selectorInvoke(name string, ctx SelectionContext, call func() error) (failure *SelectorError) {
	defer func() {
		if cause := recover(); cause != nil {
			err, ok := cause.(error)
			if !ok {
				err = fmt.Errorf("panic: %v", cause)
			}
			failure = selectorFailure("handler", name+" callback failed", ctx, err)
		}
	}()
	if err := call(); err != nil {
		return selectorFailure("handler", name+" callback failed", ctx, err)
	}
	return nil
}

func selectorTypeMatcher(input any) (func(any) bool, error) {
	if input == nil {
		return nil, nil
	}
	var entries []any
	switch union := input.(type) {
	case []any:
		entries = union
	case []string:
		entries = make([]any, len(union))
		for i, entry := range union {
			entries[i] = entry
		}
	default:
		entries = []any{input}
	}
	if len(entries) == 0 {
		return nil, fmt.Errorf("subscription type union must not be empty")
	}
	matchers := make([]func(any) bool, 0, len(entries))
	for _, entry := range entries {
		if name, ok := entry.(string); ok {
			switch name {
			case "number":
				matchers = append(matchers, func(value any) bool { _, valid := selectorFiniteNumber(value); return valid })
				continue
			case "boolean":
				entry = "bool"
			}
		}
		expected, err := types.CanonicalizeType(entry)
		if err != nil {
			return nil, err
		}
		matchers = append(matchers, func(value any) bool { return selectorMatchesType(value, expected) })
	}
	return func(value any) bool {
		for _, match := range matchers {
			if match(value) {
				return true
			}
		}
		return false
	}, nil
}

func selectorFiniteNumber(value any) (float64, bool) {
	n, ok := asFloat(value)
	return n, ok && !math.IsNaN(n) && !math.IsInf(n, 0)
}

// Selector int/float checks follow the wire value's safe-integer class, not
// the Go storage type or the spelling of an equivalent numeric token.
func selectorMatchesType(value any, expected map[string]any) bool {
	switch expected["kind"] {
	case types.KindInt, types.KindFloat:
		n, finite := selectorFiniteNumber(value)
		integral := math.Trunc(n) == n && math.Abs(n) <= 1<<53-1
		return finite && (integral == (expected["kind"] == types.KindInt))
	case types.KindObject:
		obj, ok := value.(map[string]any)
		if node, data := value.(*selectorDataNode); data && node.kind == kindObject {
			obj, ok = node.fields, true
		}
		if !ok {
			return false
		}
		fields, _ := expected["fields"].(map[string]any)
		for key, field := range fields {
			shape := field.(map[string]any)
			entry, exists := obj[key]
			if !exists && shape["kind"] == types.KindAny {
				continue
			}
			if !exists || !selectorMatchesType(entry, shape) {
				return false
			}
		}
		return true
	case types.KindArray:
		arr, ok := readArray(value)
		if node, data := value.(*selectorDataNode); data && node.kind == kindArray {
			arr, ok = node.dense, true
		}
		if !ok {
			return false
		}
		if element, ok := expected["element"].(map[string]any); ok {
			for _, entry := range arr {
				if !selectorMatchesType(entry, element) {
					return false
				}
			}
		}
		return true
	default:
		return types.ValueMatchesType(value, expected)
	}
}

func selectorSameValue(left, right any) bool {
	if number, ok := asFloat(left); ok {
		other, numeric := asFloat(right)
		return numeric && number == other
	}
	switch value := left.(type) {
	case map[string]any:
		other, ok := right.(map[string]any)
		if !ok || len(value) != len(other) {
			return false
		}
		for key, entry := range value {
			next, exists := other[key]
			if !exists || !selectorSameValue(entry, next) {
				return false
			}
		}
		return true
	case []any:
		other, ok := right.([]any)
		return ok && slices.EqualFunc(value, other, selectorSameValue)
	}
	// At this point left is a comparable JSON scalar. A container on the right
	// has a different dynamic type, so the interface comparison cannot panic.
	return left == right
}
