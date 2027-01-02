package sqlfilter

import (
	"encoding/json"
	"errors"
	"fmt"
	"strings"
	"unicode"
)

// ErrInvalidScimFilter reports a SCIM filter string that does not parse (RFC 7644 section 3.4.2.2).
var ErrInvalidScimFilter = errors.New("invalid SCIM filter")

// ScimFilter is a parsed SCIM filter expression.
type ScimFilter struct {
	// Op is a comparison (eq ne co sw ew gt ge lt le pr), a group (and, or, not) or "[]" for a
	// value path such as emails[type eq "work"].
	Op       string
	AttrPath string
	// Value is the comparison value: string, float64, bool or nil.
	Value    any
	Children []ScimFilter
}

func (f ScimFilter) isComparison() bool {
	return f.Op != "and" && f.Op != "or" && f.Op != "not" && f.Op != "[]"
}

// ParseScimFilter parses a filter string. "and" binds tighter than "or"; "not" applies to the
// parenthesised expression that follows it.
func ParseScimFilter(text string) (ScimFilter, error) {
	tokens, err := scimTokens(text)
	if err != nil {
		return ScimFilter{}, err
	}
	parser := &scimParser{tokens: tokens}
	filter, err := parser.parseOr()
	if err != nil {
		return ScimFilter{}, err
	}
	if parser.position != len(tokens) {
		return ScimFilter{}, fmt.Errorf("%w: unexpected %q", ErrInvalidScimFilter, tokens[parser.position].text)
	}
	return filter, nil
}

type scimToken struct {
	text string
	// quoted marks a string literal; text then holds the decoded value.
	quoted bool
}

func scimTokens(text string) ([]scimToken, error) {
	var tokens []scimToken
	runes := []rune(text)
	for i := 0; i < len(runes); {
		switch r := runes[i]; {
		case unicode.IsSpace(r):
			i++
		case r == '(' || r == ')' || r == '[' || r == ']':
			tokens = append(tokens, scimToken{text: string(r)})
			i++
		case r == '"':
			end := i + 1
			for end < len(runes) && runes[end] != '"' {
				if runes[end] == '\\' {
					end++
				}
				end++
			}
			if end >= len(runes) {
				return nil, fmt.Errorf("%w: unterminated string", ErrInvalidScimFilter)
			}
			var value string
			if err := json.Unmarshal([]byte(string(runes[i:end+1])), &value); err != nil {
				return nil, fmt.Errorf("%w: bad string literal", ErrInvalidScimFilter)
			}
			tokens = append(tokens, scimToken{text: value, quoted: true})
			i = end + 1
		default:
			end := i
			for end < len(runes) && !unicode.IsSpace(runes[end]) && !strings.ContainsRune(`()[]"`, runes[end]) {
				end++
			}
			tokens = append(tokens, scimToken{text: string(runes[i:end])})
			i = end
		}
	}
	return tokens, nil
}

type scimParser struct {
	tokens   []scimToken
	position int
}

func (p *scimParser) peek() (scimToken, bool) {
	if p.position >= len(p.tokens) {
		return scimToken{}, false
	}
	return p.tokens[p.position], true
}

func (p *scimParser) peekWord(word string) bool {
	token, ok := p.peek()
	return ok && !token.quoted && strings.EqualFold(token.text, word)
}

func (p *scimParser) next() (scimToken, error) {
	token, ok := p.peek()
	if !ok {
		return scimToken{}, fmt.Errorf("%w: unexpected end", ErrInvalidScimFilter)
	}
	p.position++
	return token, nil
}

func (p *scimParser) expect(text string) error {
	token, err := p.next()
	if err != nil {
		return err
	}
	if token.quoted || token.text != text {
		return fmt.Errorf("%w: expected %q, got %q", ErrInvalidScimFilter, text, token.text)
	}
	return nil
}

func (p *scimParser) parseOr() (ScimFilter, error) {
	return p.parseGroup("or", p.parseAnd)
}

func (p *scimParser) parseAnd() (ScimFilter, error) {
	return p.parseGroup("and", p.parseUnary)
}

func (p *scimParser) parseGroup(op string, parseOperand func() (ScimFilter, error)) (ScimFilter, error) {
	first, err := parseOperand()
	if err != nil {
		return ScimFilter{}, err
	}
	operands := []ScimFilter{first}
	for p.peekWord(op) {
		p.position++
		operand, err := parseOperand()
		if err != nil {
			return ScimFilter{}, err
		}
		operands = append(operands, operand)
	}
	if len(operands) == 1 {
		return first, nil
	}
	return ScimFilter{Op: op, Children: operands}, nil
}

func (p *scimParser) parseUnary() (ScimFilter, error) {
	if p.peekWord("not") {
		p.position++
		inner, err := p.parseUnary()
		if err != nil {
			return ScimFilter{}, err
		}
		return ScimFilter{Op: "not", Children: []ScimFilter{inner}}, nil
	}
	if p.peekWord("(") {
		p.position++
		inner, err := p.parseOr()
		if err != nil {
			return ScimFilter{}, err
		}
		return inner, p.expect(")")
	}
	return p.parseComparison()
}

func (p *scimParser) parseComparison() (ScimFilter, error) {
	attr, err := p.next()
	if err != nil {
		return ScimFilter{}, err
	}
	if attr.quoted || strings.ContainsAny(attr.text, "()[]") {
		return ScimFilter{}, fmt.Errorf("%w: expected an attribute, got %q", ErrInvalidScimFilter, attr.text)
	}

	if p.peekWord("[") {
		p.position++
		inner, err := p.parseOr()
		if err != nil {
			return ScimFilter{}, err
		}
		return ScimFilter{Op: "[]", AttrPath: attr.text, Children: []ScimFilter{inner}}, p.expect("]")
	}

	opToken, err := p.next()
	if err != nil {
		return ScimFilter{}, err
	}
	op := strings.ToLower(opToken.text)
	if opToken.quoted {
		op = ""
	}
	switch op {
	case "pr":
		return ScimFilter{Op: op, AttrPath: attr.text}, nil
	case "eq", "ne", "co", "sw", "ew", "gt", "ge", "lt", "le":
	default:
		return ScimFilter{}, fmt.Errorf("%w: unknown operator %q", ErrInvalidScimFilter, opToken.text)
	}

	valueToken, err := p.next()
	if err != nil {
		return ScimFilter{}, err
	}
	if valueToken.quoted {
		return ScimFilter{Op: op, AttrPath: attr.text, Value: valueToken.text}, nil
	}
	var value any
	if err := json.Unmarshal([]byte(valueToken.text), &value); err != nil {
		return ScimFilter{}, fmt.Errorf("%w: bad value %q", ErrInvalidScimFilter, valueToken.text)
	}
	switch value.(type) {
	case nil, bool, float64:
		return ScimFilter{Op: op, AttrPath: attr.text, Value: value}, nil
	default:
		return ScimFilter{}, fmt.Errorf("%w: bad value %q", ErrInvalidScimFilter, valueToken.text)
	}
}
