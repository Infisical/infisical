package template

import (
	"fmt"
	"strconv"
	"strings"
)

// Template is a parsed Handlebars template, safe for concurrent Execute calls.
type Template struct {
	root *program
}

// Parse parses Handlebars source. Supported: content, {{expr}}, {{{expr}}}, {{&expr}}, comments,
// helper calls with parameters, hash pairs and sub-expressions, blocks with {{else}} chains and block
// parameters, whitespace control (~) and standalone-line stripping. Raw blocks ({{{{raw}}}}),
// decorators and partial blocks are a parse error; a plain partial parses but cannot be rendered.
func Parse(source string) (*Template, error) {
	tokens, err := scan(source)
	if err != nil {
		return nil, err
	}
	stripWhitespace(tokens)
	root, err := buildTree(tokens)
	if err != nil {
		return nil, err
	}
	return &Template{root: root}, nil
}

type tokenKind int

const (
	tokContent tokenKind = iota
	tokComment
	tokMustache
	tokUnescaped
	tokOpen
	tokOpenInverse
	tokElse
	tokClose
	tokPartial
)

type token struct {
	kind tokenKind
	// text is the content, or the expression source inside a tag.
	text string
	// stripLeft and stripRight are the ~ markers.
	stripLeft, stripRight bool
	offset                int
}

func parseErr(source string, offset int, format string, args ...any) error {
	line := 1 + strings.Count(source[:offset], "\n")
	return fmt.Errorf("Parse error on line %d: %s", line, fmt.Sprintf(format, args...)) //nolint:staticcheck // mirrors the Handlebars message
}

// scan splits the source into content and tags.
func scan(source string) ([]*token, error) {
	var tokens []*token
	content := func(text string, offset int) {
		if text != "" {
			tokens = append(tokens, &token{kind: tokContent, text: text, offset: offset})
		}
	}

	pos := 0
	for pos < len(source) {
		open := strings.Index(source[pos:], "{{")
		if open < 0 {
			content(source[pos:], pos)
			break
		}
		open += pos

		// \{{ writes the mustache literally; \\{{ is a backslash followed by a real mustache.
		if open > pos && source[open-1] == '\\' {
			if open-1 > pos && source[open-2] == '\\' {
				content(source[pos:open-1], pos)
			} else {
				content(source[pos:open-1], pos)
				end := nextMustacheStart(source, open+2)
				content(source[open:end], open)
				pos = end
				continue
			}
		} else {
			content(source[pos:open], pos)
		}

		tok, next, err := scanTag(source, open)
		if err != nil {
			return nil, err
		}
		tokens = append(tokens, tok)
		pos = next
	}
	return tokens, nil
}

// nextMustacheStart finds where literal text after an escaped mustache ends.
func nextMustacheStart(source string, from int) int {
	next := strings.Index(source[from:], "{{")
	if next < 0 {
		return len(source)
	}
	next += from
	for next > from && source[next-1] == '\\' {
		next--
	}
	return next
}

func scanTag(source string, open int) (*token, int, error) {
	tok := &token{offset: open}
	pos := open + 2
	if strings.HasPrefix(source[pos:], "{{") {
		return nil, 0, parseErr(source, open, "raw blocks are not supported")
	}
	if pos < len(source) && source[pos] == '~' {
		tok.stripLeft = true
		pos++
	}

	closer := "}}"
	switch {
	case strings.HasPrefix(source[pos:], "!"):
		tok.kind = tokComment
		if strings.HasPrefix(source[pos:], "!--") {
			closer = "--}}"
		}
		end := strings.Index(source[pos:], closer)
		if end < 0 {
			return nil, 0, parseErr(source, open, "unterminated comment")
		}
		end += pos
		tok.stripRight = strings.HasSuffix(source[pos:end], "~") && closer == "}}"
		if closer == "--}}" && strings.HasSuffix(source[pos:end], "--~") {
			tok.stripRight = true
		}
		return tok, end + len(closer), nil
	case strings.HasPrefix(source[pos:], "{"):
		tok.kind, closer = tokUnescaped, "}}}"
		pos++
	case strings.HasPrefix(source[pos:], "&"):
		tok.kind = tokUnescaped
		pos++
	case strings.HasPrefix(source[pos:], "#>"), strings.HasPrefix(source[pos:], "#*"):
		return nil, 0, parseErr(source, open, "partial blocks and decorators are not supported")
	case strings.HasPrefix(source[pos:], "#"):
		tok.kind = tokOpen
		pos++
	case strings.HasPrefix(source[pos:], "^"):
		tok.kind = tokOpenInverse
		pos++
	case strings.HasPrefix(source[pos:], "/"):
		tok.kind = tokClose
		pos++
	case strings.HasPrefix(source[pos:], ">"):
		tok.kind = tokPartial
		pos++
	default:
		tok.kind = tokMustache
	}

	end, err := findTagEnd(source, pos, closer)
	if err != nil {
		return nil, 0, parseErr(source, open, "%s", err.Error())
	}
	inner := source[pos:end]
	if closer == "}}}" && strings.HasSuffix(inner, "~") || closer == "}}" && strings.HasSuffix(inner, "~") {
		tok.stripRight = true
		inner = inner[:len(inner)-1]
	}
	tok.text = strings.TrimSpace(inner)
	next := end + len(closer)
	if tok.kind == tokUnescaped && closer == "}}}" && tok.stripRight {
		// {{{foo}~}} is written with the ~ between the braces.
		return nil, 0, parseErr(source, open, "unexpected ~")
	}
	if closer == "}}}" && strings.HasPrefix(source[next:], "~}}") {
		tok.stripRight = true
	}

	// {{else}}, {{^}} and {{else if x}} separate the branches of a block.
	switch {
	case tok.kind == tokOpenInverse && tok.text == "":
		tok.kind = tokElse
	case tok.kind == tokMustache && (tok.text == "else" || strings.HasPrefix(tok.text, "else ") || strings.HasPrefix(tok.text, "else\t")):
		tok.kind = tokElse
		tok.text = strings.TrimSpace(tok.text[len("else"):])
	}
	return tok, next, nil
}

// findTagEnd finds the closer, skipping quoted strings and [literal segments].
func findTagEnd(source string, from int, closer string) (int, error) {
	for pos := from; pos < len(source); pos++ {
		switch source[pos] {
		case '"', '\'':
			end, err := skipQuoted(source, pos)
			if err != nil {
				return 0, err
			}
			pos = end
		case '[':
			end := strings.IndexByte(source[pos:], ']')
			if end < 0 {
				return 0, fmt.Errorf("unterminated [")
			}
			pos += end
		case '}':
			if strings.HasPrefix(source[pos:], closer) {
				return pos, nil
			}
		}
	}
	return 0, fmt.Errorf("Expecting 'CLOSE', got 'EOF'") //nolint:staticcheck // mirrors the Handlebars message
}

// skipQuoted returns the index of the closing quote of the string starting at from.
func skipQuoted(source string, from int) (int, error) {
	quote := source[from]
	for pos := from + 1; pos < len(source); pos++ {
		if source[pos] == '\\' {
			pos++
			continue
		}
		if source[pos] == quote {
			return pos, nil
		}
	}
	return 0, fmt.Errorf("unterminated string")
}

func (t *token) isStandaloneCandidate() bool {
	return t.kind == tokComment || t.kind == tokOpen || t.kind == tokOpenInverse || t.kind == tokElse || t.kind == tokClose || t.kind == tokPartial
}

// stripWhitespace applies ~ and removes the line of a block tag or comment that stands alone on it,
// as Handlebars' WhitespaceControl does.
func stripWhitespace(tokens []*token) {
	neighbor := func(i int) *token {
		if i >= 0 && i < len(tokens) && tokens[i].kind == tokContent {
			return tokens[i]
		}
		return nil
	}

	// Decide on the original text first, so one tag's stripping does not change its neighbor's decision.
	standalone := make([]bool, len(tokens))
	for i, tok := range tokens {
		if !tok.isStandaloneCandidate() {
			continue
		}
		prevOK := i == 0
		if prev := neighbor(i - 1); prev != nil {
			trailing := prev.text[len(strings.TrimRight(prev.text, " \t\r\n\f\v")):]
			prevOK = strings.Contains(trailing, "\n") || (i == 1 && strings.TrimSpace(prev.text) == "")
		}
		nextOK := i == len(tokens)-1
		if next := neighbor(i + 1); next != nil {
			leading := next.text[:len(next.text)-len(strings.TrimLeft(next.text, " \t\r\n\f\v"))]
			nextOK = strings.Contains(leading, "\n") || (i == len(tokens)-2 && strings.TrimSpace(next.text) == "")
		}
		standalone[i] = prevOK && nextOK
	}

	for i, tok := range tokens {
		prev, next := neighbor(i-1), neighbor(i+1)
		if standalone[i] {
			if prev != nil {
				prev.text = strings.TrimRight(prev.text, " \t")
			}
			if next != nil {
				next.text = strings.TrimLeft(next.text, " \t")
				next.text = strings.TrimPrefix(next.text, "\r")
				next.text = strings.TrimPrefix(next.text, "\n")
			}
		}
		if tok.stripLeft && prev != nil {
			prev.text = strings.TrimRight(prev.text, " \t\r\n\f\v")
		}
		if tok.stripRight && next != nil {
			next.text = strings.TrimLeft(next.text, " \t\r\n\f\v")
		}
	}
}

// openBlock is a block whose closing tag has not been seen yet.
type openBlock struct {
	block *blockStatement
	// into is the program statements are currently appended to.
	into *program
	// chained is true for the block an {{else if}} opened; it closes together with its parent.
	chained bool
	name    string
}

func buildTree(tokens []*token) (*program, error) {
	root := &program{}
	current := root
	var stack []*openBlock

	for _, tok := range tokens {
		switch tok.kind {
		case tokContent:
			if tok.text != "" {
				current.body = append(current.body, &contentStatement{value: tok.text})
			}
		case tokComment:
			current.body = append(current.body, &commentStatement{})
		case tokPartial:
			current.body = append(current.body, &partialStatement{name: tok.text})
		case tokMustache, tokUnescaped:
			call, _, err := parseCall(tok.text)
			if err != nil {
				return nil, err
			}
			current.body = append(current.body, &mustacheStatement{expr: call, escaped: tok.kind == tokMustache})
		case tokOpen, tokOpenInverse:
			call, blockParams, err := parseCall(tok.text)
			if err != nil {
				return nil, err
			}
			block := &blockStatement{expr: call}
			inner := &program{blockParams: blockParams}
			if tok.kind == tokOpen {
				block.program = inner
			} else {
				block.inverse = inner
			}
			current.body = append(current.body, block)
			stack = append(stack, &openBlock{block: block, into: inner, name: calleeName(call)})
			current = inner
		case tokElse:
			if len(stack) == 0 {
				return nil, fmt.Errorf("Parse error: unexpected {{else}} outside a block") //nolint:staticcheck // mirrors the Handlebars message
			}
			top := stack[len(stack)-1]
			if top.block.inverse != nil {
				return nil, fmt.Errorf("Parse error: more than one {{else}} in block %q", top.name) //nolint:staticcheck // mirrors the Handlebars message
			}
			top.block.inverse = &program{}
			top.into, current = top.block.inverse, top.block.inverse
			if tok.text == "" {
				continue
			}
			call, blockParams, err := parseCall(tok.text)
			if err != nil {
				return nil, err
			}
			chained := &blockStatement{expr: call, program: &program{blockParams: blockParams}}
			current.body = append(current.body, chained)
			stack = append(stack, &openBlock{block: chained, into: chained.program, chained: true, name: top.name})
			current = chained.program
		case tokClose:
			for len(stack) > 0 && stack[len(stack)-1].chained {
				stack = stack[:len(stack)-1]
			}
			if len(stack) == 0 {
				return nil, fmt.Errorf("Parse error: unexpected {{/%s}}", tok.text) //nolint:staticcheck // mirrors the Handlebars message
			}
			top := stack[len(stack)-1]
			if top.name != tok.text {
				return nil, fmt.Errorf("%s doesn't match %s", top.name, tok.text)
			}
			stack = stack[:len(stack)-1]
			current = root
			if len(stack) > 0 {
				current = stack[len(stack)-1].into
			}
		}
	}
	if len(stack) > 0 {
		return nil, fmt.Errorf("Parse error: block %q is not closed", stack[len(stack)-1].name) //nolint:staticcheck // mirrors the Handlebars message
	}
	return root, nil
}

func calleeName(call *callExpr) string {
	switch callee := call.callee.(type) {
	case *pathExpr:
		return callee.original
	case *literalExpr:
		return jsString(callee.value)
	}
	return ""
}

// exprParser parses the inside of a tag: callee, parameters, hash pairs and block parameters.
type exprParser struct {
	src string
	pos int
}

func parseCall(src string) (call *callExpr, blockParams []string, err error) {
	p := &exprParser{src: src}
	call, err = p.call(false)
	if err != nil {
		return nil, nil, err
	}
	p.skipSpace()
	if strings.HasPrefix(p.src[p.pos:], "as |") || strings.HasPrefix(p.src[p.pos:], "as\t|") {
		end := strings.IndexByte(p.src[p.pos+4:], '|')
		if end < 0 {
			return nil, nil, fmt.Errorf("Parse error: unterminated block params in %q", src) //nolint:staticcheck // mirrors the Handlebars message
		}
		blockParams = strings.Fields(p.src[p.pos+4 : p.pos+4+end])
		p.pos += 4 + end + 1
		p.skipSpace()
	}
	if p.pos != len(p.src) {
		return nil, nil, fmt.Errorf("Parse error: unexpected %q in %q", p.src[p.pos:], src) //nolint:staticcheck // mirrors the Handlebars message
	}
	return call, blockParams, nil
}

func (p *exprParser) skipSpace() {
	for p.pos < len(p.src) && strings.ContainsRune(" \t\r\n", rune(p.src[p.pos])) {
		p.pos++
	}
}

// call parses `callee param* hash*`; inside parentheses it stops at the closing one.
func (p *exprParser) call(inParens bool) (*callExpr, error) {
	p.skipSpace()
	callee, err := p.operand()
	if err != nil {
		return nil, err
	}
	call := &callExpr{callee: callee}
	for {
		p.skipSpace()
		if p.pos >= len(p.src) {
			if inParens {
				return nil, fmt.Errorf("Parse error: missing ) in %q", p.src) //nolint:staticcheck // mirrors the Handlebars message
			}
			return call, nil
		}
		if p.src[p.pos] == ')' {
			if !inParens {
				return nil, fmt.Errorf("Parse error: unexpected ) in %q", p.src) //nolint:staticcheck // mirrors the Handlebars message
			}
			p.pos++
			return call, nil
		}
		if !inParens && (strings.HasPrefix(p.src[p.pos:], "as |") || strings.HasPrefix(p.src[p.pos:], "as\t|")) {
			return call, nil
		}
		if key, ok := p.hashKey(); ok {
			value, err := p.operand()
			if err != nil {
				return nil, err
			}
			call.hash = append(call.hash, hashPair{key: key, value: value})
			continue
		}
		if len(call.hash) > 0 {
			return nil, fmt.Errorf("Parse error: parameter after hash in %q", p.src) //nolint:staticcheck // mirrors the Handlebars message
		}
		param, err := p.operand()
		if err != nil {
			return nil, err
		}
		call.params = append(call.params, param)
	}
}

const idTerminators = " \t\r\n!\"#%&'()*+,./;<=>@[\\]^`{|}~"

func (p *exprParser) id() string {
	start := p.pos
	for p.pos < len(p.src) && !strings.ContainsRune(idTerminators, rune(p.src[p.pos])) {
		p.pos++
	}
	return p.src[start:p.pos]
}

// hashKey consumes `key=` when the input starts with one.
func (p *exprParser) hashKey() (string, bool) {
	start := p.pos
	key := p.id()
	if key != "" && p.pos < len(p.src) && p.src[p.pos] == '=' {
		p.pos++
		return key, true
	}
	p.pos = start
	return "", false
}

func (p *exprParser) operand() (expr, error) {
	p.skipSpace()
	if p.pos >= len(p.src) {
		return nil, fmt.Errorf("Parse error: empty expression in %q", p.src) //nolint:staticcheck // mirrors the Handlebars message
	}
	switch c := p.src[p.pos]; {
	case c == '(':
		p.pos++
		return p.call(true)
	case c == '"' || c == '\'':
		end, err := skipQuoted(p.src, p.pos)
		if err != nil {
			return nil, err
		}
		raw := p.src[p.pos+1 : end]
		p.pos = end + 1
		return &literalExpr{value: strings.ReplaceAll(raw, `\`+string(c), string(c)), kind: "StringLiteral"}, nil
	case c == '-' || c >= '0' && c <= '9':
		start := p.pos
		p.pos++
		for p.pos < len(p.src) && (p.src[p.pos] == '.' || p.src[p.pos] >= '0' && p.src[p.pos] <= '9') {
			p.pos++
		}
		atEnd := p.pos == len(p.src) || strings.ContainsRune(" \t\r\n)=", rune(p.src[p.pos]))
		if number, err := strconv.ParseFloat(p.src[start:p.pos], 64); err == nil && atEnd {
			return &literalExpr{value: number, kind: "NumberLiteral"}, nil
		}
		p.pos = start
	}
	return p.path()
}

func (p *exprParser) path() (expr, error) {
	start := p.pos
	path := &pathExpr{}
	if p.src[p.pos] == '@' {
		path.data = true
		p.pos++
	}
	for first := true; ; first = false {
		var segment string
		switch {
		case p.pos < len(p.src) && p.src[p.pos] == '[':
			end := strings.IndexByte(p.src[p.pos:], ']')
			if end < 0 {
				return nil, fmt.Errorf("Parse error: unterminated [ in %q", p.src) //nolint:staticcheck // mirrors the Handlebars message
			}
			segment = p.src[p.pos+1 : p.pos+end]
			p.pos += end + 1
			path.parts = append(path.parts, segment)
		case strings.HasPrefix(p.src[p.pos:], ".."):
			p.pos += 2
			if len(path.parts) > 0 {
				return nil, fmt.Errorf("Invalid path: %s", p.src[start:p.pos]) //nolint:staticcheck // the Handlebars message, shown to users
			}
			path.depth++
		case strings.HasPrefix(p.src[p.pos:], ".") && first:
			p.pos++
			path.scoped = true
		default:
			segment = p.id()
			switch {
			case segment == "":
				return nil, fmt.Errorf("Parse error: unexpected %q in %q", p.src[p.pos:], p.src) //nolint:staticcheck // mirrors the Handlebars message
			case segment == "this" && len(path.parts) == 0:
				path.scoped = path.scoped || first
			default:
				path.parts = append(path.parts, segment)
			}
		}
		if p.pos < len(p.src) && (p.src[p.pos] == '.' || p.src[p.pos] == '/') && p.pos+1 < len(p.src) &&
			!strings.ContainsRune(" \t\r\n)", rune(p.src[p.pos+1])) {
			p.pos++
			continue
		}
		break
	}
	path.original = p.src[start:p.pos]

	if !path.data && path.depth == 0 && !path.scoped && len(path.parts) == 1 && path.original == path.parts[0] {
		switch path.original {
		case "true":
			return &literalExpr{value: true, kind: "BooleanLiteral"}, nil
		case "false":
			return &literalExpr{value: false, kind: "BooleanLiteral"}, nil
		case "null":
			return &literalExpr{value: nil, kind: "NullLiteral"}, nil
		case "undefined":
			return &literalExpr{value: nil, kind: "UndefinedLiteral"}, nil
		}
	}
	return path, nil
}
