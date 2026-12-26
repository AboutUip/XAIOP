package xaiop

import (
	"bytes"
	"fmt"
	"strings"
	"unicode/utf8"
)

type selectorInput uint8

const (
	selectorString selectorInput = iota + 1
	selectorBytes
)

type selectorLineState uint8

const (
	selectorLineStart selectorLineState = iota
	selectorLineHead
	selectorLineRaw
	selectorLineValue
	selectorLineSkip
	selectorLineAnnotation
	selectorLineUnsupported
)

const selectorUTF8Window = 16 * 1024

type selectorChunk interface{ string | []byte }

// Push ingests a piece of UTF-8 wire text. Splits may occur between any bytes.
func (s *XaiopSelector) Push(chunk string) error {
	return pushSelector(s, chunk, selectorString)
}

// PushBytes ingests a piece of UTF-8 wire bytes. Use either Push or PushBytes
// for a stream. The input slice need only remain valid until PushBytes returns.
func (s *XaiopSelector) PushBytes(chunk []byte) error {
	return pushSelector(s, chunk, selectorBytes)
}

func pushSelector[C selectorChunk](s *XaiopSelector, chunk C, input selectorInput) error {
	if err := s.guard(); err != nil {
		return err
	}
	if len(chunk) == 0 {
		return nil
	}
	if s.input != 0 && s.input != input {
		return fmt.Errorf("use either Push or PushBytes for a selector stream")
	}
	s.input = input
	s.busy = true
	defer func() { s.busy = false }()
	for len(chunk) > 0 {
		end := min(len(chunk), selectorUTF8Window)
		if err := decodeSelectorBlock(s, chunk[:end]); err != nil {
			s.close()
			return err
		}
		chunk = chunk[end:]
	}
	return nil
}

// Finish validates and commits an unfinished final phase, if there is one.
// It closes the selector even when an error occurs.
func (s *XaiopSelector) Finish() error {
	if err := s.guard(); err != nil {
		return err
	}
	s.busy = true
	defer func() {
		s.close()
		s.busy = false
	}()
	if s.utf8Len != 0 {
		return s.utf8Error()
	}
	if s.started {
		if err := s.endLine(); err != nil {
			return err
		}
	}
	if s.dirty {
		return s.publish(SelectorBoundaryEOF)
	}
	return nil
}

func (s *XaiopSelector) utf8Error() *SelectorError {
	return &SelectorError{Code: "utf8", Message: "invalid or incomplete UTF-8", SelectionContext: SelectionContext{Line: s.line + 1}}
}

// Validate a bounded block before dispatching any phase from it. Only an
// incomplete rune may cross a block; there is no decoded copy of the input.
func decodeSelectorBlock[C selectorChunk](s *XaiopSelector, chunk C) error {
	var lead []byte
	if s.utf8Len != 0 {
		for len(chunk) != 0 && !utf8.FullRune(s.utf8Tail[:s.utf8Len]) {
			s.utf8Tail[s.utf8Len] = chunk[0]
			s.utf8Len++
			chunk = chunk[1:]
		}
		lead = s.utf8Tail[:s.utf8Len]
		if !utf8.FullRune(lead) {
			return nil
		}
		if !utf8.Valid(lead) {
			return s.utf8Error()
		}
	}
	end := len(chunk)
	if end != 0 && chunk[end-1] >= utf8.RuneSelf {
		start := end - 1
		for start > 0 && end-start < utf8.UTFMax && !utf8.RuneStart(chunk[start]) {
			start--
		}
		if !selectorFullRune(chunk[start:]) {
			end = start
		}
	}
	if !selectorValidUTF8(chunk[:end]) {
		return s.utf8Error()
	}
	if len(lead) != 0 {
		if err := scanSelectorChunk(s, lead); err != nil {
			return err
		}
	}
	s.utf8Len = len(chunk) - end
	for i := range s.utf8Len {
		s.utf8Tail[i] = chunk[end+i]
	}
	return scanSelectorChunk(s, chunk[:end])
}

func selectorFullRune[C selectorChunk](chunk C) bool {
	switch text := any(chunk).(type) {
	case string:
		return utf8.FullRuneInString(text)
	default:
		return utf8.FullRune(any(chunk).([]byte))
	}
}

func selectorValidUTF8[C selectorChunk](chunk C) bool {
	switch text := any(chunk).(type) {
	case string:
		return utf8.ValidString(text)
	default:
		return utf8.Valid(any(chunk).([]byte))
	}
}

func selectorLineBreak[C selectorChunk](chunk C) int {
	switch text := any(chunk).(type) {
	case string:
		return strings.IndexAny(text, "\n\r")
	default:
		return bytes.IndexAny(any(chunk).([]byte), "\n\r")
	}
}

func selectorIndexByte[C selectorChunk](chunk C, b byte) int {
	switch text := any(chunk).(type) {
	case string:
		return strings.IndexByte(text, b)
	default:
		return bytes.IndexByte(any(chunk).([]byte), b)
	}
}

func selectorWrite[C selectorChunk](buffer *strings.Builder, chunk C) {
	switch text := any(chunk).(type) {
	case string:
		buffer.WriteString(text)
	case []byte:
		buffer.Write(text)
	}
}

func scanSelectorChunk[C selectorChunk](s *XaiopSelector, chunk C) error {
	for len(chunk) != 0 {
		if s.skipLF {
			s.skipLF = false
			if chunk[0] == '\n' {
				chunk = chunk[1:]
				continue
			}
		}
		end := selectorLineBreak(chunk)
		if end < 0 {
			return scanSelectorPiece(s, chunk)
		}
		if s.data != nil && end == 1 && !s.started && !s.emptyLine && strings.ContainsRune(".<>-", rune(chunk[0])) {
			if err := s.shortCursorLine(chunk[0]); err != nil {
				return err
			}
		} else {
			if end != 0 {
				if err := scanSelectorPiece(s, chunk[:end]); err != nil {
					return err
				}
			}
			if err := s.endLine(); err != nil {
				return err
			}
		}
		s.skipLF = chunk[end] == '\r'
		chunk = chunk[end+1:]
	}
	return nil
}

func (s *XaiopSelector) shortCursorLine(head byte) error {
	s.line++
	if head == '.' {
		return s.closePhase()
	}
	s.dirty = true
	switch head {
	case '<':
		return s.data.pop(s.line)
	case '>':
		return s.data.anonymous(kindObject, s.line)
	default:
		return s.data.anonymous(kindArray, s.line)
	}
}

func scanSelectorPiece[C selectorChunk](s *XaiopSelector, chunk C) error {
	if s.emptyLine {
		return &SyntaxError{Message: "empty line is a Content syntax error", Line: s.line + 1}
	}
	if !s.started {
		s.started = true
		if s.line == 0 && len(chunk) >= 3 && chunk[0] == 0xef && chunk[1] == 0xbb && chunk[2] == 0xbf {
			chunk = chunk[3:]
		}
	}
	if len(chunk) == 0 {
		return nil
	}
	if s.state == selectorLineStart {
		s.state = selectorLineRaw
		if s.data != nil {
			switch chunk[0] {
			case '#':
				s.state = selectorLineAnnotation
			case '=', '!', '?', '&':
				s.state = selectorLineUnsupported
				s.parts.WriteByte(chunk[0])
			case '<', '>', '@': // full cursor label or path
			default:
				s.state = selectorLineHead
			}
		}
	}
	if s.state == selectorLineHead {
		colon := selectorIndexByte(chunk, ':')
		if colon >= 0 {
			var keep bool
			var err error
			if s.parts.Len() == 0 {
				keep, err = beginSelectorContent(s.data, chunk[:colon], s.line+1)
			} else {
				selectorWrite(&s.parts, chunk[:colon])
				keep, err = beginSelectorContent(s.data, s.takeParts(), s.line+1)
			}
			if err != nil {
				return err
			}
			chunk = chunk[colon+1:]
			s.state = selectorLineSkip
			if keep {
				s.state = selectorLineValue
			}
		}
	}
	switch s.state {
	case selectorLineAnnotation, selectorLineUnsupported:
		return nil
	case selectorLineSkip:
		return scanSelectorEscapes(s, chunk)
	default:
		selectorWrite(&s.parts, chunk)
		return nil
	}
}

func scanSelectorEscapes[C selectorChunk](s *XaiopSelector, chunk C) error {
	for len(chunk) != 0 {
		if s.holdSlash {
			s.holdSlash = false
			switch chunk[0] {
			case 'n', 'r', '\\':
				chunk = chunk[1:]
			default:
				return &SyntaxError{Message: "unknown Content escape \\" + string(chunk[0]), Line: s.line + 1}
			}
		}
		slash := selectorIndexByte(chunk, '\\')
		if slash < 0 {
			return nil
		}
		s.holdSlash = true
		chunk = chunk[slash+1:]
	}
	return nil
}

func (s *XaiopSelector) takeParts() string {
	text := s.parts.String()
	s.parts.Reset()
	return text
}

func (s *XaiopSelector) endLine() error {
	if !s.started {
		s.emptyLine = true
		return nil
	}
	s.line++
	state := s.state
	s.state, s.started = selectorLineStart, false
	if s.holdSlash {
		return &SyntaxError{Message: "incomplete Content escape (trailing backslash)", Line: s.line}
	}
	text := s.takeParts()
	dot := (state == selectorLineHead || state == selectorLineRaw) && text == "."
	if s.live != nil {
		// FeedLine also strips one BOM at line one. Preserve any second BOM.
		if s.line == 1 && strings.HasPrefix(text, "\ufeff") {
			text = "\ufeff" + text
		}
		if err := s.live.FeedLine(text).err; err != nil {
			return err
		}
	} else {
		var err error
		switch state {
		case selectorLineSkip, selectorLineAnnotation:
		case selectorLineValue:
			err = s.data.endContent(text, s.line)
		default:
			if !dot {
				err = s.data.cursorLine(text, s.line)
			}
		}
		if err != nil {
			return err
		}
	}
	if !dot {
		s.dirty = true
		return nil
	}
	return s.closePhase()
}

func (s *XaiopSelector) closePhase() error {
	if err := s.publish(SelectorBoundaryDot); err != nil {
		return err
	}
	if s.data != nil {
		s.data.reset()
	}
	s.dirty = false
	return nil
}
