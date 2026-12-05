package xaiop

import "strings"

// DecideDrop drops the current fragment, line, or error.
// A nil decide result keeps the current text. A string rewrites it.
var DecideDrop = &decideSentinel{name: "drop"}

type decideSentinel struct{ name string }

var (
	decideStructure = &decideSentinel{name: "structure"}
	decideGuess     = &decideSentinel{name: "guess"}
)

// DecideStructure asks the parser to apply the structure recover policy.
func DecideStructure(ctx map[string]any) any {
	if ctx["when"] != "error" {
		return nil
	}
	return decideStructure
}

// DecideGuess asks the parser to apply the guess recover policy.
func DecideGuess(ctx map[string]any) any {
	if ctx["when"] != "error" {
		return nil
	}
	return decideGuess
}

// DecideGate forwards only lines a decide hook kept.
type DecideGate struct {
	parser *XaiopByteParser
}

// NewDecideGate builds a walk-mode parser that records committed lines.
func NewDecideGate(symbolKeys bool, fns []func(map[string]any) any) *DecideGate {
	p := NewXaiopByteParser(byteModeWalk, symbolKeys, true)
	p.RetainWire()
	for _, fn := range fns {
		if fn != nil {
			p.OnDecide(fn)
		}
	}
	return &DecideGate{parser: p}
}

// OnDecide appends a hook.
func (g *DecideGate) OnDecide(fn func(map[string]any) any) {
	g.parser.OnDecide(fn)
}

// Push feeds one chunk and returns the lines completed by it.
func (g *DecideGate) Push(chunk string) (string, error) {
	if chunk == "" {
		return "", nil
	}
	if _, err := g.parser.PushString(chunk); err != nil {
		return "", err
	}
	return g.parser.TakeWire(), nil
}

// Finish flushes a trailing line and returns it.
func (g *DecideGate) Finish() (string, error) {
	if !g.parser.finished && !g.parser.failed {
		if _, err := g.parser.Finish(); err != nil {
			return "", err
		}
	}
	return g.parser.TakeWire(), nil
}

// OnDecide registers a decide hook. nil keeps, DecideDrop drops, a string rewrites.
func (p *XaiopByteParser) OnDecide(fn func(map[string]any) any) {
	if fn == nil {
		panic("OnDecide requires a function")
	}
	p.deciders = append(p.deciders, fn)
}

// RetainWire keeps committed lines for TakeWire.
func (p *XaiopByteParser) RetainWire() { p.retainWire = true }

// TakeWire returns committed lines since the last call, each terminated by a newline.
func (p *XaiopByteParser) TakeWire() string {
	if len(p.wireOut) == 0 {
		return ""
	}
	out := strings.Join(p.wireOut, "\n") + "\n"
	p.wireOut = nil
	return out
}

func (p *XaiopByteParser) offer(code, message, raw string, key *string, paths [][]any, midLine bool) (bool, error) {
	if len(p.deciders) == 0 || p.inDecide {
		return false, nil
	}
	p.inDecide = true
	defer func() { p.inDecide = false }()
	verdict := p.callDecide(map[string]any{
		"when":    "error",
		"code":    code,
		"message": message,
		"line":    p.completed + 1,
		"raw":     raw,
	})
	if verdict == DecideDrop {
		p.cancel(key, paths)
		p.resetAfterDecide()
		p.completed++
		p.skipRest = midLine
		return true, nil
	}
	if s, ok := verdict.(string); ok {
		p.cancel(key, paths)
		p.resetAfterDecide()
		p.skipRest = midLine
		if err := p.drive(s, nil, nil); err != nil {
			return true, p.fail("syntax", err.Error())
		}
		return true, nil
	}
	if sent, ok := verdict.(*decideSentinel); ok && (sent == decideStructure || sent == decideGuess) {
		prev := p.recover
		p.recover = sent.name
		line := p.completed + 1
		err := p.onLineError(raw, key, paths, byteErr(message, code, &line))
		p.recover = prev
		p.resetAfterDecide()
		p.skipRest = midLine
		return true, err
	}
	return false, nil
}

func (p *XaiopByteParser) callDecide(detail map[string]any) any {
	when, _ := detail["when"].(string)
	value := detail["raw"]
	if when == "text" {
		value = detail["text"]
	}
	changed := false
	for _, fn := range p.deciders {
		ctx := map[string]any{"when": when}
		switch when {
		case "text":
			ctx["key"] = detail["key"]
			ctx["paths"] = detail["paths"]
			ctx["text"] = value
		case "line":
			ctx["raw"] = value
			if s, ok := value.(string); ok {
				ctx["view"] = classifyByteLine(s)
			}
		default:
			ctx["code"] = detail["code"]
			ctx["message"] = detail["message"]
			ctx["line"] = detail["line"]
			ctx["raw"] = value
		}
		verdict := fn(ctx)
		if verdict == DecideDrop {
			return DecideDrop
		}
		if sent, ok := verdict.(*decideSentinel); ok && (sent == decideStructure || sent == decideGuess) {
			if when != "error" {
				panic("DecideStructure and DecideGuess are only valid for an error")
			}
			return sent
		}
		if s, ok := verdict.(string); ok {
			value = s
			changed = true
			continue
		}
		if verdict != nil {
			panic("decide hook must return a string, DecideDrop, or nil")
		}
	}
	if changed {
		return value
	}
	return nil
}

func (p *XaiopByteParser) resetAfterDecide() {
	p.lineBuf.Reset()
	p.pending.Reset()
	p.holdSlash = false
	p.openKey = nil
	p.openPaths = nil
	p.poison = false
	p.state = "line"
	p.clearText()
}

func (p *XaiopByteParser) clearText() {
	p.textPieces = nil
	p.textTouched = false
}

func (p *XaiopByteParser) remember(line string) {
	if p.retainWire {
		p.wireOut = append(p.wireOut, line)
	}
}

func (p *XaiopByteParser) burnLine(text string, i int) int {
	for i < len(text) {
		c := text[i]
		i++
		if c == '\n' || c == '\r' {
			if c == '\r' {
				p.skipLf = true
			}
			p.skipRest = false
			p.state = "line"
			break
		}
	}
	return i
}

func escapeContentGo(text string) string {
	var b strings.Builder
	for _, r := range text {
		switch r {
		case '\\':
			b.WriteString(`\\`)
		case '\n':
			b.WriteString(`\n`)
		case '\r':
			b.WriteString(`\r`)
		default:
			b.WriteRune(r)
		}
	}
	return b.String()
}
