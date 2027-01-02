package picomatch

import (
	"regexp"
	"slices"
	"sort"
	"strings"

	"github.com/dlclark/regexp2"
)

// This file is a line-by-line port of picomatch 4.0.7 `lib/parse.js` for POSIX paths, with the options
// the backend uses (`dot`, and `strictSlashes: false`). It turns a glob into the source of the same
// JavaScript regular expression picomatch builds, so matching agrees with the TS backend on every
// pattern, including the ones picomatch treats in surprising ways.

const (
	dotLiteral   = `\.`
	plusLiteral  = `\+`
	slashLiteral = `\/`
	oneChar      = `(?=.)`
	qmark        = `[^/]`
	endAnchor    = `(?:\/|$)`
	startAnchor  = `(?:^|\/)`
	dotsSlash    = dotLiteral + `{1,2}` + endAnchor
	noDot        = `(?!\.)`
	noDots       = `(?!` + startAnchor + dotsSlash + `)`
	noDotSlash   = `(?!\.{0,1}` + endAnchor + `)`
	noDotsSlash  = `(?!` + dotsSlash + `)`
	qmarkNoDot   = `[^.\/]`
	starSource   = qmark + `*?`
)

var posixClasses = map[string]string{
	"alnum":  `a-zA-Z0-9`,
	"alpha":  `a-zA-Z`,
	"ascii":  `\x00-\x7F`,
	"blank":  ` \t`,
	"cntrl":  `\x00-\x1F\x7F`,
	"digit":  `0-9`,
	"graph":  `\x21-\x7E`,
	"lower":  `a-z`,
	"print":  `\x20-\x7E `,
	"punct":  "\\-!\"#$%&'()\\*+,./:;<=>?@[\\]^_`{|}~",
	"space":  ` \t\r\n\v\f`,
	"upper":  `A-Z`,
	"word":   `A-Za-z0-9_`,
	"xdigit": `A-Fa-f0-9`,
}

var replacements = map[string]string{"***": "*", "**/**": "**", "**/**/**": "**"}

var (
	regexSpecialChars        = regexp.MustCompile(`[-*+?.^${}(|)\[\]]`)
	regexNonSpecialChars     = regexp.MustCompile(`^[^@!\[\].,$*+?^{}()|\\/]+`)
	regexSpecialCharsBackref = regexp2.MustCompile(`(\\?)((\W)(\3*))`, regexp2.ECMAScript)
	fastpathExcluded         = regexp.MustCompile(`(^[*!]|[/()\[\]{}"])`)
	backslashRun             = regexp.MustCompile(`\\+`)
	simpleAtGroup            = regexp.MustCompile(`^@\([^\\()\[\]{}|]+\)$`)
	escapedChar              = regexp.MustCompile(`\\(.)`)
	onlyStarsAndQmarks       = regexp.MustCompile(`^[*?]+$`)
	onlyClosingParens        = regexp.MustCompile(`^\)+$`)
	dotExtension             = regexp.MustCompile(`^\.[^\\/.]+$`)
	lookbehindOrNamedGroup   = regexp.MustCompile(`<([!=]|\w+>)`)
	fastpathExtension        = regexp.MustCompile(`^(.*?)\.(\w+)$`)
)

func hasRegexChars(s string) bool { return regexSpecialChars.MatchString(s) }

func escapeRegex(s string) string { return regexSpecialChars.ReplaceAllString(s, `\$0`) }

func escapeLast(input string, char byte, lastIdx int) string {
	if lastIdx < 0 {
		return input
	}
	if lastIdx >= len(input) {
		lastIdx = len(input) - 1
	}
	idx := strings.LastIndexByte(input[:lastIdx+1], char)
	if idx == -1 {
		return input
	}
	if idx > 0 && input[idx-1] == '\\' {
		return escapeLast(input, char, idx-1)
	}
	return input[:idx] + `\` + input[idx:]
}

type token struct {
	kind      string
	value     string
	output    string
	hasOutput bool
	prev      *token

	extglob bool
	posix   bool
	star    bool
	dots    bool
	comma   bool

	outputIndex int
	tokensIndex int
}

func (t *token) text() string {
	if t.hasOutput {
		return t.output
	}
	return t.value
}

func (t *token) setOutput(output string) {
	t.output = output
	t.hasOutput = true
}

type extglobState struct {
	kind        string
	open        string
	close       string
	inner       string
	prev        *token
	parens      int
	output      string
	startIndex  int
	tokensIndex int
}

func extglobChars(char string) extglobState {
	switch char {
	case "!":
		return extglobState{kind: "negate", open: "(?:(?!(?:", close: "))" + starSource + ")"}
	case "?":
		return extglobState{kind: "qmark", open: "(?:", close: ")?"}
	case "+":
		return extglobState{kind: "plus", open: "(?:", close: ")+"}
	case "*":
		return extglobState{kind: "star", open: "(?:", close: ")*"}
	default:
		return extglobState{kind: "at", open: "(?:", close: ")"}
	}
}

type parseOptions struct {
	dot       bool
	bash      bool
	fastpaths bool
}

type parseState struct {
	output  string
	negated bool
}

func globstarSource(dot bool) string {
	inner := dotLiteral
	if dot {
		inner = dotsSlash
	}
	return `(?:(?:(?!` + startAnchor + inner + `).)*?)`
}

func expandRange(args []string) string {
	sort.Strings(args)
	value := "[" + strings.Join(args, "-") + "]"
	if _, err := regexp2.Compile(value, regexp2.ECMAScript); err != nil {
		escaped := make([]string, len(args))
		for i, arg := range args {
			escaped[i] = escapeRegex(arg)
		}
		return strings.Join(escaped, "..")
	}
	return value
}

func splitTopLevel(input string) []string {
	var parts []string
	bracket, paren, quote := 0, 0, 0
	var value strings.Builder
	escaped := false
	for _, ch := range input {
		if escaped {
			value.WriteRune(ch)
			escaped = false
			continue
		}
		if ch == '\\' {
			value.WriteRune(ch)
			escaped = true
			continue
		}
		if ch == '"' {
			quote = 1 - quote
			value.WriteRune(ch)
			continue
		}
		if quote == 0 {
			switch {
			case ch == '[':
				bracket++
			case ch == ']' && bracket > 0:
				bracket--
			case bracket == 0:
				switch {
				case ch == '(':
					paren++
				case ch == ')' && paren > 0:
					paren--
				case ch == '|' && paren == 0:
					parts = append(parts, value.String())
					value.Reset()
					continue
				}
			}
		}
		value.WriteRune(ch)
	}
	return append(parts, value.String())
}

func isPlainBranch(branch string) bool {
	escaped := false
	for _, ch := range branch {
		if escaped {
			escaped = false
			continue
		}
		if ch == '\\' {
			escaped = true
			continue
		}
		if strings.ContainsRune("?*+@!()[]{}", ch) {
			return false
		}
	}
	return true
}

func normalizeSimpleBranch(branch string) (string, bool) {
	value := strings.TrimSpace(branch)
	for simpleAtGroup.MatchString(value) {
		value = value[2 : len(value)-1]
	}
	if !isPlainBranch(value) {
		return "", false
	}
	return escapedChar.ReplaceAllString(value, "$1"), true
}

func hasRepeatedCharPrefixOverlap(branches []string) bool {
	var values []string
	for _, branch := range branches {
		if value, ok := normalizeSimpleBranch(branch); ok && value != "" {
			values = append(values, value)
		}
	}
	for i := range values {
		for j := i + 1; j < len(values); j++ {
			a, b := values[i], values[j]
			char := a[:1]
			if a != strings.Repeat(char, len(a)) || b != strings.Repeat(char, len(b)) {
				continue
			}
			if a == b || strings.HasPrefix(a, b) || strings.HasPrefix(b, a) {
				return true
			}
		}
	}
	return false
}

type repeatedExtglob struct {
	kind byte
	body string
	end  int
}

func parseRepeatedExtglob(pattern string, requireEnd bool) (repeatedExtglob, bool) {
	if len(pattern) < 2 || (pattern[0] != '+' && pattern[0] != '*') || pattern[1] != '(' {
		return repeatedExtglob{}, false
	}
	bracket, paren, quote := 0, 0, 0
	escaped := false
	for i := 1; i < len(pattern); i++ {
		ch := pattern[i]
		if escaped {
			escaped = false
			continue
		}
		if ch == '\\' {
			escaped = true
			continue
		}
		if ch == '"' {
			quote = 1 - quote
			continue
		}
		if quote == 1 {
			continue
		}
		if ch == '[' {
			bracket++
			continue
		}
		if ch == ']' && bracket > 0 {
			bracket--
			continue
		}
		if bracket > 0 {
			continue
		}
		if ch == '(' {
			paren++
			continue
		}
		if ch == ')' {
			paren--
			if paren == 0 {
				if requireEnd && i != len(pattern)-1 {
					return repeatedExtglob{}, false
				}
				return repeatedExtglob{kind: pattern[0], body: pattern[2:i], end: i}, true
			}
		}
	}
	return repeatedExtglob{}, false
}

func buildCharClassStar(chars []string) string {
	if len(chars) == 1 {
		return escapeRegex(chars[0]) + "*"
	}
	var source strings.Builder
	for _, ch := range chars {
		source.WriteString(escapeRegex(ch))
	}
	return "[" + source.String() + "]*"
}

func starExtglobSequenceChars(pattern string) []string {
	index := 0
	var chars []string
	for index < len(pattern) {
		match, ok := parseRepeatedExtglob(pattern[index:], false)
		if !ok || match.kind != '*' {
			return nil
		}
		branches := splitTopLevel(match.body)
		if len(branches) != 1 {
			return nil
		}
		branch, ok := normalizeSimpleBranch(strings.TrimSpace(branches[0]))
		if !ok || len([]rune(branch)) != 1 {
			return nil
		}
		chars = append(chars, branch)
		index += match.end + 1
	}
	return chars
}

func repeatedExtglobRecursion(pattern string) int {
	depth := 0
	value := strings.TrimSpace(pattern)
	match, ok := parseRepeatedExtglob(value, true)
	for ok {
		depth++
		value = strings.TrimSpace(match.body)
		match, ok = parseRepeatedExtglob(value, true)
	}
	return depth
}

// analyzeRepeatedExtglob reports whether a `+(...)` or `*(...)` body could backtrack catastrophically,
// and when it can be rewritten safely, the rewritten source. picomatch allows no nested repetition.
func analyzeRepeatedExtglob(body string) (risky bool, safeOutput string) {
	branches := splitTopLevel(body)
	for i := range branches {
		branches[i] = strings.TrimSpace(branches[i])
	}
	if len(branches) > 1 {
		if slices.Contains(branches, "") || slices.ContainsFunc(branches, onlyStarsAndQmarks.MatchString) ||
			hasRepeatedCharPrefixOverlap(branches) {
			return true, ""
		}
	}
	var safeChars []string
	sawStarSequence := false
	combinable := true
	for _, branch := range branches {
		if chars := starExtglobSequenceChars(branch); len(chars) > 0 {
			sawStarSequence = true
			safeChars = append(safeChars, chars...)
			continue
		}
		if literal, ok := normalizeSimpleBranch(branch); ok && len([]rune(literal)) == 1 {
			safeChars = append(safeChars, literal)
			continue
		}
		combinable = false
		if repeatedExtglobRecursion(branch) > 0 {
			return true, ""
		}
	}
	if sawStarSequence {
		if !combinable {
			return true, ""
		}
		var unique []string
		for _, ch := range safeChars {
			if !slices.Contains(unique, ch) {
				unique = append(unique, ch)
			}
		}
		return true, buildCharClassStar(unique)
	}
	return false, ""
}

func wrapOutput(input string, negated bool) string {
	output := "^(?:" + input + ")$"
	if negated {
		output = "(?:^(?!" + output + ").*$)"
	}
	return output
}

func parseFastpath(input string, opts parseOptions) string {
	star := starSource
	if opts.bash {
		star = globstarSource(opts.dot)
	}
	qmarkStart := qmarkNoDot
	if opts.dot {
		qmarkStart = qmark
	}
	backslashes := false
	output, _ := regexSpecialCharsBackref.ReplaceFunc(input, func(m regexp2.Match) string {
		esc, chars, first, rest := m.GroupByNumber(1).String(), m.GroupByNumber(2).String(), m.GroupByNumber(3).String(), m.GroupByNumber(4).String()
		restLen := len([]rune(rest))
		switch first {
		case `\`:
			backslashes = true
			return m.String()
		case "?":
			if esc != "" {
				return esc + first + strings.Repeat(qmark, restLen)
			}
			if m.Index == 0 {
				return qmarkStart + strings.Repeat(qmark, restLen)
			}
			return strings.Repeat(qmark, len([]rune(chars)))
		case ".":
			return strings.Repeat(dotLiteral, len([]rune(chars)))
		case "*":
			if esc != "" {
				if rest != "" {
					return esc + first + star
				}
				return esc + first
			}
			return star
		}
		if esc != "" {
			return m.String()
		}
		return `\` + m.String()
	}, -1, -1)
	if backslashes {
		output = backslashRun.ReplaceAllStringFunc(output, func(m string) string {
			if len(m)%2 == 0 {
				return `\\`
			}
			return `\`
		})
	}
	return output
}

func parse(pattern string, opts parseOptions) parseState {
	if replacement, ok := replacements[pattern]; ok {
		pattern = replacement
	}

	bos := &token{kind: "bos", hasOutput: true}
	tokens := []*token{bos}
	nodot := noDot
	if opts.dot {
		nodot = ""
	}
	globstar := globstarSource(opts.dot)
	star := starSource
	if opts.bash {
		star = globstar
	}

	var state parseState
	var output string
	stateStart := 0
	index := -1
	backtrack := false
	brackets, bracesCount, parens, quotes := 0, 0, 0, 0

	pattern = strings.TrimPrefix(pattern, "./")
	input := []rune(pattern)
	length := len(input)

	var extglobs []*extglobState
	var braces []*token
	var stack []string
	prev := bos
	var value string

	eos := func() bool { return index == length-1 }
	peek := func(n int) string {
		if i := index + n; i >= 0 && i < length {
			return string(input[i])
		}
		return ""
	}
	advance := func() string {
		index++
		if index < length {
			return string(input[index])
		}
		return ""
	}
	remaining := func() string {
		if index+1 >= length {
			return ""
		}
		return string(input[index+1:])
	}
	appendToken := func(t *token) { output += t.text() }
	increment := func(counter *int, name string) {
		*counter++
		stack = append(stack, name)
	}
	decrement := func(counter *int) {
		*counter--
		if len(stack) > 0 {
			stack = stack[:len(stack)-1]
		}
	}
	push := func(tok *token) {
		if prev.kind == "globstar" {
			isBrace := bracesCount > 0 && (tok.kind == "comma" || tok.kind == "brace")
			isExtglob := tok.extglob || (len(extglobs) > 0 && (tok.kind == "pipe" || tok.kind == "paren"))
			if tok.kind != "slash" && tok.kind != "paren" && !isBrace && !isExtglob {
				output = output[:len(output)-len(prev.output)]
				prev.kind = "star"
				prev.value = "*"
				prev.setOutput(star)
				output += prev.output
			}
		}
		if len(extglobs) > 0 && tok.kind != "paren" {
			extglobs[len(extglobs)-1].inner += tok.value
		}
		if tok.value != "" || tok.output != "" {
			appendToken(tok)
		}
		if prev.kind == "text" && tok.kind == "text" {
			prev.setOutput(prev.text() + tok.value)
			prev.value += tok.value
			return
		}
		tok.prev = prev
		tokens = append(tokens, tok)
		prev = tok
	}
	negate := func() bool {
		count := 1
		for peek(1) == "!" && (peek(2) != "(" || peek(3) == "?") {
			advance()
			stateStart++
			count++
		}
		if count%2 == 0 {
			return false
		}
		state.negated = true
		stateStart++
		return true
	}
	extglobOpen := func(kind, char string) {
		ext := extglobChars(char)
		ext.prev = prev
		ext.parens = parens
		ext.output = output
		ext.startIndex = index
		ext.tokensIndex = len(tokens)
		increment(&parens, "parens")
		opener := ""
		if output == "" {
			opener = oneChar
		}
		push(&token{kind: kind, value: char, output: opener, hasOutput: true})
		push(&token{kind: "paren", extglob: true, value: advance(), output: ext.open, hasOutput: true})
		extglobs = append(extglobs, &ext)
	}
	extglobClose := func(ext *extglobState) {
		literal := string(input[ext.startIndex : index+1])
		body := string(input[ext.startIndex+2 : index])
		risky, safeOutput := analyzeRepeatedExtglob(body)
		if (ext.kind == "plus" || ext.kind == "star") && risky {
			open := tokens[ext.tokensIndex]
			open.kind = "text"
			open.value = literal
			if safeOutput != "" {
				if ext.output == "" {
					safeOutput = oneChar + safeOutput
				}
				open.setOutput(safeOutput)
			} else {
				open.setOutput(escapeRegex(literal))
			}
			for _, t := range tokens[ext.tokensIndex+1:] {
				t.value = ""
				t.setOutput("")
			}
			output = ext.output + open.output
			backtrack = true
			push(&token{kind: "paren", extglob: true, value: value, output: "", hasOutput: true})
			decrement(&parens)
			return
		}
		closing := ext.close
		if ext.kind == "negate" {
			extglobStar := star
			if len([]rune(ext.inner)) > 1 && strings.Contains(ext.inner, "/") {
				extglobStar = globstar
			}
			if extglobStar != star || eos() || onlyClosingParens.MatchString(remaining()) {
				closing = ")$))" + extglobStar
			}
			if rest := remaining(); strings.Contains(ext.inner, "*") && rest != "" && dotExtension.MatchString(rest) {
				expression := parse(rest, parseOptions{dot: opts.dot, bash: opts.bash}).output
				closing = ")" + expression + ")" + extglobStar + ")"
			}
		}
		push(&token{kind: "paren", extglob: true, value: value, output: closing, hasOutput: true})
		decrement(&parens)
	}

	if opts.fastpaths && !fastpathExcluded.MatchString(pattern) {
		state.output = wrapOutput(parseFastpath(pattern, opts), state.negated)
		return state
	}

	for !eos() {
		value = advance()
		if value == "\x00" {
			continue
		}

		if value == `\` {
			next := peek(1)
			if (next == "/" && !opts.bash) || next == "." || next == ";" {
				continue
			}
			if next == "" {
				value += `\`
				push(&token{kind: "text", value: value})
				continue
			}
			if run := backslashRun.FindString(remaining()); len(run) > 2 {
				index += len(run)
				if len(run)%2 != 0 {
					value += `\`
				}
			}
			value += advance()
			if brackets == 0 {
				push(&token{kind: "text", value: value})
				continue
			}
		}

		if brackets > 0 && (value != "]" || prev.value == "[" || prev.value == "[^") {
			if value == ":" {
				inner := prev.value[1:]
				if strings.Contains(inner, "[") {
					prev.posix = true
					if strings.Contains(inner, ":") {
						idx := strings.LastIndex(prev.value, "[")
						pre := prev.value[:idx]
						rest := ""
						if idx+2 <= len(prev.value) {
							rest = prev.value[idx+2:]
						}
						if posix, ok := posixClasses[rest]; ok {
							prev.value = pre + posix
							backtrack = true
							advance()
							if bos.output == "" && slices.Index(tokens, prev) == 1 {
								bos.output = oneChar
							}
							continue
						}
					}
				}
			}
			if (value == "[" && peek(1) != ":") || (value == "-" && peek(1) == "]") {
				value = `\` + value
			}
			if value == "]" && (prev.value == "[" || prev.value == "[^") {
				value = `\` + value
			}
			prev.value += value
			output += value
			continue
		}

		if quotes == 1 && value != `"` {
			value = escapeRegex(value)
			prev.value += value
			output += value
			continue
		}

		if value == `"` {
			quotes = 1 - quotes
			continue
		}

		if value == "(" {
			increment(&parens, "parens")
			push(&token{kind: "paren", value: value})
			continue
		}

		if value == ")" {
			if len(extglobs) > 0 && parens == extglobs[len(extglobs)-1].parens+1 {
				ext := extglobs[len(extglobs)-1]
				extglobs = extglobs[:len(extglobs)-1]
				extglobClose(ext)
				continue
			}
			closing := `\)`
			if parens > 0 {
				closing = ")"
			}
			push(&token{kind: "paren", value: value, output: closing, hasOutput: true})
			decrement(&parens)
			continue
		}

		if value == "[" {
			if !strings.Contains(remaining(), "]") {
				value = `\` + value
			} else {
				increment(&brackets, "brackets")
			}
			push(&token{kind: "bracket", value: value})
			continue
		}

		if value == "]" {
			if prev.kind == "bracket" && len(prev.value) == 1 {
				push(&token{kind: "text", value: value, output: `\` + value, hasOutput: true})
				continue
			}
			if brackets == 0 {
				push(&token{kind: "text", value: value, output: `\` + value, hasOutput: true})
				continue
			}
			decrement(&brackets)
			prevValue := prev.value[1:]
			if !prev.posix && strings.HasPrefix(prevValue, "^") && !strings.Contains(prevValue, "/") {
				value = "/" + value
			}
			prev.value += value
			output += value
			if hasRegexChars(prevValue) {
				continue
			}
			escaped := escapeRegex(prev.value)
			output = output[:len(output)-len(prev.value)]
			prev.value = "(?:" + escaped + "|" + prev.value + ")"
			output += prev.value
			continue
		}

		if value == "{" {
			increment(&bracesCount, "braces")
			open := &token{kind: "brace", value: value, output: "(", hasOutput: true, outputIndex: len(output), tokensIndex: len(tokens)}
			braces = append(braces, open)
			push(open)
			continue
		}

		if value == "}" {
			if len(braces) == 0 {
				push(&token{kind: "text", value: value, output: value, hasOutput: true})
				continue
			}
			brace := braces[len(braces)-1]
			closing := ")"
			if brace.dots {
				all := slices.Clone(tokens)
				var rangeArgs []string
				for i := len(all) - 1; i >= 0; i-- {
					tokens = tokens[:len(tokens)-1]
					if all[i].kind == "brace" {
						break
					}
					if all[i].kind != "dots" {
						rangeArgs = append([]string{all[i].value}, rangeArgs...)
					}
				}
				closing = expandRange(rangeArgs)
				backtrack = true
			}
			if !brace.comma && !brace.dots {
				out := output[:brace.outputIndex]
				toks := tokens[brace.tokensIndex:]
				brace.value = `\{`
				brace.setOutput(`\{`)
				value = `\}`
				closing = `\}`
				output = out
				for _, t := range toks {
					if t.output != "" {
						output += t.output
					} else {
						output += t.value
					}
				}
			}
			push(&token{kind: "brace", value: value, output: closing, hasOutput: true})
			decrement(&bracesCount)
			braces = braces[:len(braces)-1]
			continue
		}

		if value == "|" {
			push(&token{kind: "text", value: value})
			continue
		}

		if value == "," {
			separator := value
			if len(braces) > 0 && len(stack) > 0 && stack[len(stack)-1] == "braces" {
				braces[len(braces)-1].comma = true
				separator = "|"
			}
			push(&token{kind: "comma", value: value, output: separator, hasOutput: true})
			continue
		}

		if value == "/" {
			if prev.kind == "dot" && index == stateStart+1 {
				stateStart = index + 1
				output = ""
				tokens = tokens[:len(tokens)-1]
				prev = bos
				continue
			}
			push(&token{kind: "slash", value: value, output: slashLiteral, hasOutput: true})
			continue
		}

		if value == "." {
			if bracesCount > 0 && prev.kind == "dot" {
				if prev.value == "." {
					prev.setOutput(dotLiteral)
				}
				prev.kind = "dots"
				prev.output += value
				prev.value += value
				braces[len(braces)-1].dots = true
				continue
			}
			if bracesCount+parens == 0 && prev.kind != "bos" && prev.kind != "slash" {
				push(&token{kind: "text", value: value, output: dotLiteral, hasOutput: true})
				continue
			}
			push(&token{kind: "dot", value: value, output: dotLiteral, hasOutput: true})
			continue
		}

		if value == "?" {
			isGroup := prev.value == "("
			if !isGroup && peek(1) == "(" && peek(2) != "?" {
				extglobOpen("qmark", value)
				continue
			}
			if prev.kind == "paren" {
				next := peek(1)
				escaped := value
				if (prev.value == "(" && !strings.ContainsAny(next, "!=<:")) ||
					(next == "<" && !lookbehindOrNamedGroup.MatchString(remaining())) {
					escaped = `\` + value
				}
				push(&token{kind: "text", value: value, output: escaped, hasOutput: true})
				continue
			}
			if !opts.dot && (prev.kind == "slash" || prev.kind == "bos") {
				push(&token{kind: "qmark", value: value, output: qmarkNoDot, hasOutput: true})
				continue
			}
			push(&token{kind: "qmark", value: value, output: qmark, hasOutput: true})
			continue
		}

		if value == "!" {
			if peek(1) == "(" && (peek(2) != "?" || !strings.ContainsAny(peek(3), "!=<:")) {
				extglobOpen("negate", value)
				continue
			}
			if index == 0 {
				negate()
				continue
			}
		}

		if value == "+" {
			if peek(1) == "(" && peek(2) != "?" {
				extglobOpen("plus", value)
				continue
			}
			if prev.value == "(" {
				push(&token{kind: "plus", value: value, output: plusLiteral, hasOutput: true})
				continue
			}
			if prev.kind == "bracket" || prev.kind == "paren" || prev.kind == "brace" || parens > 0 {
				push(&token{kind: "plus", value: value})
				continue
			}
			push(&token{kind: "plus", value: plusLiteral})
			continue
		}

		if value == "@" {
			if peek(1) == "(" && peek(2) != "?" {
				push(&token{kind: "at", extglob: true, value: value, output: "", hasOutput: true})
				continue
			}
			push(&token{kind: "text", value: value})
			continue
		}

		if value != "*" {
			if value == "$" || value == "^" {
				value = `\` + value
			}
			if match := regexNonSpecialChars.FindString(remaining()); match != "" {
				value += match
				index += len([]rune(match))
			}
			push(&token{kind: "text", value: value})
			continue
		}

		if prev.kind == "globstar" || prev.star {
			prev.kind = "star"
			prev.star = true
			prev.value += value
			prev.setOutput(star)
			backtrack = true
			continue
		}

		rest := remaining()
		if len(rest) > 1 && rest[0] == '(' && rest[1] != '?' {
			extglobOpen("star", value)
			continue
		}

		if prev.kind == "star" {
			prior := prev.prev
			before := prior.prev
			isStart := prior.kind == "slash" || prior.kind == "bos"
			afterStar := before != nil && (before.kind == "star" || before.kind == "globstar")

			if rest := remaining(); opts.bash && (!isStart || (rest != "" && rest[0] != '/')) {
				push(&token{kind: "star", value: value, output: "", hasOutput: true})
				continue
			}

			isBrace := bracesCount > 0 && (prior.kind == "comma" || prior.kind == "brace")
			isExtglob := len(extglobs) > 0 && (prior.kind == "pipe" || prior.kind == "paren")
			if !isStart && prior.kind != "paren" && !isBrace && !isExtglob {
				push(&token{kind: "star", value: value, output: "", hasOutput: true})
				continue
			}

			for strings.HasPrefix(rest, "/**") {
				if after := peek(4); after != "" && after != "/" {
					break
				}
				rest = rest[3:]
				index += 3
			}

			isEnd := eos()
			if !isEnd && parens > 0 && rest == strings.Repeat(")", parens) {
				isEnd = !slices.ContainsFunc(extglobs, func(e *extglobState) bool { return e.kind == "negate" })
			}

			if prior.kind == "bos" && eos() {
				prev.kind = "globstar"
				prev.value += value
				prev.setOutput(globstar)
				output = prev.output
				continue
			}

			if prior.kind == "slash" && prior.prev.kind != "bos" && !afterStar && isEnd {
				output = output[:len(output)-len(prior.output+prev.output)]
				prior.setOutput("(?:" + prior.output)
				prev.kind = "globstar"
				prev.setOutput(globstar + "|$)")
				prev.value += value
				output += prior.output + prev.output
				continue
			}

			if prior.kind == "slash" && prior.prev.kind != "bos" && strings.HasPrefix(rest, "/") {
				end := ""
				if len(rest) > 1 {
					end = "|$"
				}
				output = output[:len(output)-len(prior.output+prev.output)]
				prior.setOutput("(?:" + prior.output)
				prev.kind = "globstar"
				prev.setOutput(globstar + slashLiteral + "|" + slashLiteral + end + ")")
				prev.value += value
				output += prior.output + prev.output
				advance()
				push(&token{kind: "slash", value: "/", output: "", hasOutput: true})
				continue
			}

			if prior.kind == "bos" && strings.HasPrefix(rest, "/") {
				prev.kind = "globstar"
				prev.value += value
				prev.setOutput("(?:^|" + slashLiteral + "|" + globstar + slashLiteral + ")")
				output = prev.output
				advance()
				push(&token{kind: "slash", value: "/", output: "", hasOutput: true})
				continue
			}

			output = output[:len(output)-len(prev.output)]
			prev.kind = "globstar"
			prev.setOutput(globstar)
			prev.value += value
			output += prev.output
			continue
		}

		tok := &token{kind: "star", value: value, output: star, hasOutput: true}
		if opts.bash {
			tok.output = ".*?"
			if prev.kind == "bos" || prev.kind == "slash" {
				tok.output = nodot + tok.output
			}
			push(tok)
			continue
		}
		if index == stateStart || prev.kind == "slash" || prev.kind == "dot" {
			switch {
			case prev.kind == "dot":
				output += noDotSlash
				prev.output += noDotSlash
			case opts.dot:
				output += noDotsSlash
				prev.output += noDotsSlash
			default:
				output += nodot
				prev.output += nodot
			}
			if peek(1) != "*" {
				output += oneChar
				prev.output += oneChar
			}
		}
		push(tok)
	}

	for ; brackets > 0; brackets-- {
		output = escapeLast(output, '[', len(output)-1)
	}
	for ; parens > 0; parens-- {
		output = escapeLast(output, '(', len(output)-1)
	}
	for ; bracesCount > 0; bracesCount-- {
		output = escapeLast(output, '{', len(output)-1)
	}

	if prev.kind == "star" || prev.kind == "bracket" {
		push(&token{kind: "maybe_slash", value: "", output: slashLiteral + "?", hasOutput: true})
	}

	if backtrack {
		output = ""
		for _, t := range tokens {
			output += t.text()
		}
	}

	state.output = output
	return state
}

// fastpathSource ports `parse.fastpaths`: the fixed regex sources picomatch uses for a handful of
// common patterns that start with "*" or ".".
func fastpathSource(input string, dot, bash bool) string {
	if replacement, ok := replacements[input]; ok {
		input = replacement
	}
	nodot, slashDot := noDot, noDot
	if dot {
		nodot, slashDot = noDots, noDotsSlash
	}
	star := starSource
	if bash {
		star = ".*?"
	}
	globstar := globstarSource(dot)

	var create func(str string) string
	create = func(str string) string {
		switch str {
		case "*":
			return nodot + oneChar + star
		case ".*":
			return dotLiteral + oneChar + star
		case "*.*":
			return nodot + star + dotLiteral + oneChar + star
		case "*/*":
			return nodot + star + slashLiteral + oneChar + slashDot + star
		case "**":
			return nodot + globstar
		case "**/*":
			return "(?:" + nodot + globstar + slashLiteral + ")?" + slashDot + oneChar + star
		case "**/*.*":
			return "(?:" + nodot + globstar + slashLiteral + ")?" + slashDot + star + dotLiteral + oneChar + star
		case "**/.*":
			return "(?:" + nodot + globstar + slashLiteral + ")?" + dotLiteral + oneChar + star
		}
		match := fastpathExtension.FindStringSubmatch(str)
		if match == nil {
			return ""
		}
		source := create(match[1])
		if source == "" {
			return ""
		}
		return source + dotLiteral + match[2]
	}

	source := create(strings.TrimPrefix(input, "./"))
	if source != "" {
		source += slashLiteral + "?"
	}
	return source
}

// regexSource ports `picomatch.makeRe`.
func regexSource(pattern string, dot, bash bool) string {
	output, negated := "", false
	if pattern[0] == '.' || pattern[0] == '*' {
		output = fastpathSource(pattern, dot, bash)
	}
	if output == "" {
		parsed := parse(pattern, parseOptions{dot: dot, bash: bash, fastpaths: true})
		output, negated = parsed.output, parsed.negated
	}
	source := "^(?:" + output + ")$"
	if negated {
		source = "^(?!" + source + ").*$"
	}
	return source
}
