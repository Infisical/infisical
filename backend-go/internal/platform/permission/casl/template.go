package casl

import (
	"fmt"
	"strconv"
	"strings"
	"unicode/utf16"

	"github.com/infisical/api/internal/platform/permission/picomatch"
)

// Custom roles and privileges may hold Handlebars templates such as "{{identity.username}}" in their
// conditions. The TS backend renders the JSON of the rules with handlebars.js; this file implements the
// part of Handlebars those templates can use: expressions, the stripPrefix and trimSuffix helpers, and
// the if / unless / with / each blocks. Anything else is an error, never a silent pass-through.

// missingAsPlaceholder is a template object whose absent keys render back as their own placeholder
// ("{{identity.metadata.team}}"), so a condition on an attribute the actor lacks matches nothing
// instead of matching an empty string.
type missingAsPlaceholder struct {
	values map[string]any
	path   string
}

func (m missingAsPlaceholder) lookup(key string) any {
	if value, ok := m.values[key]; ok {
		return value
	}
	return "{{" + m.path + "." + key + "}}"
}

type templateNode struct {
	text string

	// expression or block opener: the helper or path, then its parameters
	params    []templateParam
	unescaped bool

	block    string
	body     []templateNode
	elseBody []templateNode
}

type templateParam struct {
	isLiteral bool
	literal   any
	path      string
}

func renderTemplate(source string, context any) (string, error) {
	parser := templateParser{source: source}
	nodes, closing, err := parser.parseNodes()
	if err != nil {
		return "", err
	}
	if closing != "" {
		return "", fmt.Errorf("template: unexpected {{%s}}", closing)
	}
	var out strings.Builder
	if err := renderNodes(&out, nodes, context); err != nil {
		return "", err
	}
	return out.String(), nil
}

type templateParser struct {
	source string
	pos    int
}

// parseNodes reads nodes until the end of input or a tag that closes or splits the current block
// ("/if", "else", "else if x"), which it returns unconsumed of meaning to the caller.
func (p *templateParser) parseNodes() (nodes []templateNode, stop string, err error) {
	for p.pos < len(p.source) {
		open := strings.Index(p.source[p.pos:], "{{")
		if open < 0 {
			nodes = append(nodes, templateNode{text: p.source[p.pos:]})
			p.pos = len(p.source)
			break
		}
		text := p.source[p.pos : p.pos+open]
		p.pos += open

		triple := strings.HasPrefix(p.source[p.pos:], "{{{")
		openLen, closeToken := 2, "}}"
		if triple {
			openLen, closeToken = 3, "}}}"
		}
		end := strings.Index(p.source[p.pos+openLen:], closeToken)
		if end < 0 {
			return nil, "", fmt.Errorf("template: unclosed tag at offset %d", p.pos)
		}
		inner := p.source[p.pos+openLen : p.pos+openLen+end]
		p.pos += openLen + end + len(closeToken)

		if strings.HasPrefix(inner, "~") {
			inner = inner[1:]
			text = strings.TrimRight(text, " \t\r\n")
		}
		if text != "" {
			nodes = append(nodes, templateNode{text: text})
		}
		if strings.HasSuffix(inner, "~") {
			inner = inner[:len(inner)-1]
			p.pos += len(p.source[p.pos:]) - len(strings.TrimLeft(p.source[p.pos:], " \t\r\n"))
		}
		inner = strings.TrimSpace(inner)

		switch {
		case strings.HasPrefix(inner, "!"):
			continue
		case strings.HasPrefix(inner, "/"), inner == "else", inner == "^", strings.HasPrefix(inner, "else "):
			return nodes, inner, nil
		case strings.HasPrefix(inner, "#"):
			node, err := p.parseBlock(strings.TrimSpace(inner[1:]))
			if err != nil {
				return nil, "", err
			}
			nodes = append(nodes, node)
		default:
			unescaped := triple
			if strings.HasPrefix(inner, "&") {
				unescaped = true
				inner = strings.TrimSpace(inner[1:])
			}
			params, err := parseTemplateParams(inner)
			if err != nil {
				return nil, "", err
			}
			nodes = append(nodes, templateNode{params: params, unescaped: unescaped})
		}
	}
	return nodes, "", nil
}

func (p *templateParser) parseBlock(opener string) (templateNode, error) {
	params, err := parseTemplateParams(opener)
	if err != nil {
		return templateNode{}, err
	}
	if params[0].isLiteral {
		return templateNode{}, fmt.Errorf("template: invalid block {{#%s}}", opener)
	}
	node := templateNode{block: params[0].path, params: params[1:]}
	switch node.block {
	case "if", "unless", "with", "each":
		if len(node.params) != 1 {
			return templateNode{}, fmt.Errorf("template: {{#%s}} takes one argument", node.block)
		}
	default:
		return templateNode{}, fmt.Errorf("template: unsupported block {{#%s}}", node.block)
	}

	body, stop, err := p.parseNodes()
	if err != nil {
		return templateNode{}, err
	}
	node.body = body
	switch {
	case stop == "/"+node.block:
		return node, nil
	case stop == "else" || stop == "^":
		node.elseBody, stop, err = p.parseNodes()
		if err != nil {
			return templateNode{}, err
		}
		if stop != "/"+node.block {
			return templateNode{}, fmt.Errorf("template: {{#%s}} is not closed", node.block)
		}
		return node, nil
	case strings.HasPrefix(stop, "else "):
		// "{{else if x}}" chains a nested block that shares this block's closing tag.
		chained, err := p.parseChainedBlock(strings.TrimSpace(stop[len("else "):]), node.block)
		if err != nil {
			return templateNode{}, err
		}
		node.elseBody = []templateNode{chained}
		return node, nil
	}
	return templateNode{}, fmt.Errorf("template: {{#%s}} is not closed", node.block)
}

func (p *templateParser) parseChainedBlock(opener, closes string) (templateNode, error) {
	params, err := parseTemplateParams(opener)
	if err != nil {
		return templateNode{}, err
	}
	if params[0].isLiteral || (params[0].path != "if" && params[0].path != "unless") || len(params) != 2 {
		return templateNode{}, fmt.Errorf("template: unsupported {{else %s}}", opener)
	}
	node := templateNode{block: params[0].path, params: params[1:]}
	body, stop, err := p.parseNodes()
	if err != nil {
		return templateNode{}, err
	}
	node.body = body
	switch {
	case stop == "/"+closes:
		return node, nil
	case stop == "else" || stop == "^":
		node.elseBody, stop, err = p.parseNodes()
		if err != nil {
			return templateNode{}, err
		}
		if stop == "/"+closes {
			return node, nil
		}
	case strings.HasPrefix(stop, "else "):
		chained, err := p.parseChainedBlock(strings.TrimSpace(stop[len("else "):]), closes)
		if err != nil {
			return templateNode{}, err
		}
		node.elseBody = []templateNode{chained}
		return node, nil
	}
	return templateNode{}, fmt.Errorf("template: {{#%s}} is not closed", closes)
}

func parseTemplateParams(expression string) ([]templateParam, error) {
	var params []templateParam
	for i := 0; i < len(expression); {
		c := expression[i]
		switch {
		case c == ' ' || c == '\t' || c == '\n' || c == '\r':
			i++
		case c == '\'' || c == '"':
			end := strings.IndexByte(expression[i+1:], c)
			if end < 0 {
				return nil, fmt.Errorf("template: unterminated string in {{%s}}", expression)
			}
			params = append(params, templateParam{isLiteral: true, literal: expression[i+1 : i+1+end]})
			i += end + 2
		default:
			end := i
			for end < len(expression) && !strings.ContainsRune(" \t\r\n", rune(expression[end])) {
				end++
			}
			word := expression[i:end]
			i = end
			switch {
			case word == "true":
				params = append(params, templateParam{isLiteral: true, literal: true})
			case word == "false":
				params = append(params, templateParam{isLiteral: true, literal: false})
			case word == "null" || word == "undefined":
				params = append(params, templateParam{isLiteral: true})
			case strings.ContainsAny(word, `()=|\"'`):
				return nil, fmt.Errorf("template: unsupported syntax %q", word)
			default:
				if number, err := strconv.ParseFloat(word, 64); err == nil {
					params = append(params, templateParam{isLiteral: true, literal: number})
				} else {
					params = append(params, templateParam{path: word})
				}
			}
		}
	}
	if len(params) == 0 {
		return nil, fmt.Errorf("template: empty expression")
	}
	return params, nil
}

func renderNodes(out *strings.Builder, nodes []templateNode, context any) error {
	for _, node := range nodes {
		switch {
		case node.block != "":
			if err := renderBlock(out, node, context); err != nil {
				return err
			}
		case node.params == nil:
			out.WriteString(node.text)
		default:
			value, err := evalExpression(node.params, context)
			if err != nil {
				return err
			}
			text := templateString(value)
			if !node.unescaped {
				text = escapeHandlebars(text)
			}
			out.WriteString(text)
		}
	}
	return nil
}

func renderBlock(out *strings.Builder, node templateNode, context any) error {
	value := evalParam(node.params[0], context)
	switch node.block {
	case "if", "unless":
		chosen := node.body
		if templateTruthy(value) == (node.block == "unless") {
			chosen = node.elseBody
		}
		return renderNodes(out, chosen, context)
	case "with":
		if !templateTruthy(value) {
			return renderNodes(out, node.elseBody, context)
		}
		return renderNodes(out, node.body, value)
	default:
		items, isList := value.([]any)
		if !isList || len(items) == 0 {
			return renderNodes(out, node.elseBody, context)
		}
		for _, item := range items {
			if err := renderNodes(out, node.body, item); err != nil {
				return err
			}
		}
		return nil
	}
}

func evalExpression(params []templateParam, context any) (any, error) {
	if params[0].isLiteral {
		if len(params) > 1 {
			return nil, fmt.Errorf("template: a literal cannot take arguments")
		}
		return params[0].literal, nil
	}
	helper := params[0].path
	args := make([]any, len(params)-1)
	for i, param := range params[1:] {
		args[i] = evalParam(param, context)
	}
	arg := func(i int) any {
		if i < len(args) {
			return args[i]
		}
		return nil
	}
	switch helper {
	case "stripPrefix":
		return stripPrefix(arg(0), arg(1)), nil
	case "trimSuffix":
		return trimSuffix(arg(0), arg(1)), nil
	}
	if len(args) > 0 {
		return nil, fmt.Errorf("template: missing helper %q", helper)
	}
	return lookupTemplatePath(context, helper), nil
}

func evalParam(param templateParam, context any) any {
	if param.isLiteral {
		return param.literal
	}
	return lookupTemplatePath(context, param.path)
}

func lookupTemplatePath(context any, path string) any {
	path = strings.TrimPrefix(path, "this.")
	path = strings.TrimPrefix(path, "./")
	if path == "this" || path == "." {
		return context
	}
	current := context
	for _, key := range strings.Split(path, ".") {
		key = strings.TrimSuffix(strings.TrimPrefix(key, "["), "]")
		switch typed := current.(type) {
		case map[string]any:
			current = typed[key]
		case missingAsPlaceholder:
			current = typed.lookup(key)
		case []any:
			index, err := strconv.Atoi(key)
			if err != nil || index < 0 || index >= len(typed) {
				return nil
			}
			current = typed[index]
		default:
			return nil
		}
	}
	return current
}

func templateTruthy(value any) bool {
	switch typed := value.(type) {
	case nil:
		return false
	case string:
		return typed != ""
	case bool:
		return typed
	case float64:
		return typed != 0
	case []any:
		return len(typed) > 0
	}
	return true
}

// templateString is JavaScript's string conversion of a rendered value.
func templateString(value any) string {
	switch typed := value.(type) {
	case nil:
		return ""
	case string:
		return typed
	case bool:
		return strconv.FormatBool(typed)
	case float64:
		return strconv.FormatFloat(typed, 'f', -1, 64)
	case []any:
		parts := make([]string, len(typed))
		for i, item := range typed {
			parts[i] = templateString(item)
		}
		return strings.Join(parts, ",")
	}
	return "[object Object]"
}

var handlebarsEscapes = strings.NewReplacer(
	"&", "&amp;", "<", "&lt;", ">", "&gt;", `"`, "&quot;", "'", "&#x27;", "`", "&#x60;", "=", "&#x3D;",
)

func escapeHandlebars(text string) string { return handlebarsEscapes.Replace(text) }

func stripPrefix(text, prefix any) string {
	if !templateTruthy(text) {
		return ""
	}
	value := templateString(text)
	return strings.TrimPrefix(value, templateString(prefix))
}

const (
	trimSuffixMaxGlobInputLength = 256
	trimSuffixMaxGlobWildcards   = 5
)

// trimSuffix removes the shortest suffix of text that matches suffix, which may be a glob. The limits
// keep a customer-written pattern from costing more than a few hundred cheap matches per render.
func trimSuffix(text, suffix any) string {
	if !templateTruthy(text) {
		return ""
	}
	value := templateString(text)
	pattern, isString := suffix.(string)
	if !isString || pattern == "" || utf16Length(pattern) > trimSuffixMaxGlobInputLength {
		return value
	}
	if !picomatch.IsGlob(pattern) {
		return strings.TrimSuffix(value, pattern)
	}
	if strings.Count(pattern, "*")+strings.Count(pattern, "?") > trimSuffixMaxGlobWildcards {
		return value
	}
	if utf16Length(value) > trimSuffixMaxGlobInputLength {
		return value
	}
	matcher, err := picomatch.Compile(pattern, picomatch.Options{Dot: true})
	if err != nil {
		return value
	}
	runes := []rune(value)
	for i := len(runes); i >= 0; i-- {
		if matcher.Match(string(runes[i:])) {
			return string(runes[:i])
		}
	}
	return value
}

func utf16Length(text string) int { return len(utf16.Encode([]rune(text))) }

// OnlyIdentityTemplates reports whether every placeholder in text is an escaped "{{identity.*}}"
// path or one of the stripPrefix and trimSuffix helpers, which is all a stored rule may template.
// Blocks, comments, partials, unescaped output and literals are refused.
func OnlyIdentityTemplates(text string) bool {
	for {
		open := strings.Index(text, "{{")
		if open < 0 {
			return true
		}
		text = text[open+2:]
		if strings.HasPrefix(text, "{") {
			return false
		}
		end := strings.Index(text, "}}")
		if end < 0 {
			return false
		}
		expression := strings.TrimSpace(strings.Trim(text[:end], "~"))
		text = text[end+2:]

		// A backslash or quote cannot be written in a stored rule without its JSON escape, which
		// Handlebars does not parse.
		if expression == "" || strings.ContainsAny(expression, `\"'()`) || strings.ContainsAny(expression[:1], "!#/^&>*") {
			return false
		}
		path := strings.Fields(expression)[0]
		switch path {
		case "stripPrefix", "trimSuffix":
			continue
		case "else", "true", "false", "null", "undefined":
			return false
		}
		if !strings.Contains(path, "identity.") || (path[0] >= '0' && path[0] <= '9') || path[0] == '-' {
			return false
		}
	}
}
