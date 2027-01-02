package models

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

var (
	heredocIdentifier      = regexp.MustCompile(`^[A-Za-z_][A-Za-z0-9_-]*$`)
	escapedTemplateMarkers = regexp.MustCompile(`(\$\$|%%)\{`)
)

func unescapeTemplateMarkers(text string) string {
	return escapedTemplateMarkers.ReplaceAllStringFunc(text, func(m string) string { return m[1:] })
}

func isHexDigits(s string) bool {
	for _, c := range s {
		if !strings.ContainsRune("0123456789abcdefABCDEF", c) {
			return false
		}
	}
	return true
}

// decodeHclQuoted decodes the escapes of a quoted HCL string; ok is false for one HCL would refuse.
func decodeHclQuoted(inner string) (string, bool) {
	var decoded strings.Builder
	simple := map[byte]string{'n': "\n", 'r': "\r", 't': "\t", '"': `"`, '\\': `\`}
	for at := 0; at < len(inner); at++ {
		char := inner[at]
		var next byte
		if at+1 < len(inner) {
			next = inner[at+1]
		}
		switch {
		case char == '\\':
			if s, ok := simple[next]; ok {
				decoded.WriteString(s)
				at++
			} else if next == 'u' || next == 'U' {
				width := 4
				if next == 'U' {
					width = 8
				}
				if at+2+width > len(inner) {
					return "", false
				}
				hex := inner[at+2 : at+2+width]
				if !isHexDigits(hex) {
					return "", false
				}
				codePoint, err := strconv.ParseUint(hex, 16, 32)
				if err != nil || codePoint > 0x10ffff {
					return "", false
				}
				decoded.WriteRune(rune(codePoint))
				at += 1 + width
			} else {
				return "", false
			}
		case (char == '$' || char == '%') && next == char && at+2 < len(inner) && inner[at+2] == '{':
			decoded.WriteByte(char)
			decoded.WriteByte('{')
			at += 2
		default:
			decoded.WriteByte(char)
		}
	}
	return decoded.String(), true
}

// quotedMembersOf returns the text between every pair of quotes, escapes left as written. HCL ends a quoted string at
// its line, so a quote left open is dropped at the line break and the scan resumes there.
func quotedMembersOf(value string) []string {
	var members []string
	for open := strings.IndexByte(value, '"'); open != -1; {
		at := open + 1
		for at < len(value) && value[at] != '"' && value[at] != '\n' {
			if value[at] == '\\' && (at+1 >= len(value) || value[at+1] != '\n') {
				at += 2
			} else {
				at++
			}
		}
		closed := at < len(value) && value[at] == '"'
		if closed {
			members = append(members, value[open+1:at])
			at++
		}
		if at >= len(value) {
			break
		}
		next := strings.IndexByte(value[at:], '"')
		if next == -1 {
			break
		}
		open = at + next
	}
	return members
}

func trimSpacesAndTabs(text string) string { return strings.Trim(text, " \t") }

// isHclSpace is what Go's unicode.IsSpace accepts, which is what HCL strips from the lines of a `<<-` heredoc, less
// the line feed the lines were split on.
func isHclSpace(r rune) bool {
	switch r {
	case '\t', '\v', '\f', '\r', ' ', 0x85, 0xa0, 0x1680, 0x2028, 0x2029, 0x202f, 0x205f, 0x3000:
		return true
	}
	return r >= 0x2000 && r <= 0x200a
}

// leadingSpacesOf counts leading space characters; the TS spec counts UTF-16 units and every one of them is a
// single unit, so counting runes matches.
func leadingSpacesOf(line string) int {
	count := 0
	for _, r := range line {
		if !isHclSpace(r) {
			break
		}
		count++
	}
	return count
}

// heredocsOf returns every heredoc, from a line ending in `<<ID` or `<<-ID` to the next line holding only ID. Each
// closing line is found through an index of the lines, never by scanning ahead, so a value full of heredocs that
// never close stays linear. A heredoc's string ends in a newline, which the engine drops when it prints the value as
// a heredoc again, so both forms are returned.
func heredocsOf(value string) []string {
	lines := strings.Split(value, "\n")
	for i, line := range lines {
		lines[i] = strings.TrimSuffix(line, "\r")
	}
	linesByText := map[string][]int{}
	for i, line := range lines {
		text := trimSpacesAndTabs(line)
		linesByText[text] = append(linesByText[text], i)
	}
	nextLineHolding := func(text string, after int) int {
		indexes := linesByText[text]
		at := sort.Search(len(indexes), func(i int) bool { return indexes[i] > after })
		if at < len(indexes) {
			return indexes[at]
		}
		return -1
	}
	var found []string
	for index := 0; index < len(lines); index++ {
		line := lines[index]
		opener := strings.LastIndex(line, "<<")
		if opener == -1 {
			continue
		}
		indented := opener+2 < len(line) && line[opener+2] == '-'
		identifier := line[opener+2:]
		if indented {
			identifier = line[opener+3:]
		}
		if !heredocIdentifier.MatchString(identifier) {
			continue
		}
		closer := nextLineHolding(identifier, index)
		if closer == -1 {
			continue
		}
		body := append([]string{}, lines[index+1:closer]...)
		if indented {
			strip := -1
			for _, bodyLine := range body {
				width := leadingSpacesOf(bodyLine)
				if width < utf8.RuneCountInString(bodyLine) && (strip == -1 || width < strip) {
					strip = width
				}
			}
			for i, bodyLine := range body {
				width := leadingSpacesOf(bodyLine)
				body[i] = bodyLine[byteOffsetOfRune(bodyLine, min(max(strip, 0), width)):]
			}
		}
		content := unescapeTemplateMarkers(strings.Join(body, "\n"))
		found = append(found, content+"\n", content)
		index = closer
	}
	return found
}

func byteOffsetOfRune(s string, n int) int {
	offset := 0
	for i := 0; i < n && offset < len(s); i++ {
		_, size := utf8.DecodeRuneInString(s[offset:])
		offset += size
	}
	return offset
}

// SensitiveStringsOf returns every string worth masking for one sensitive variable: the value itself and, for an HCL
// value, the strings it is written with (quoted members and heredocs, raw and decoded), which the engine prints on
// their own. Mirrors the gateway masker so a value hidden in the log is hidden in the plan and state summaries too.
func SensitiveStringsOf(value string, isHcl bool) []string {
	candidates := []string{value}
	if isHcl {
		for _, inner := range quotedMembersOf(value) {
			candidates = append(candidates, inner)
			if decoded, ok := decodeHclQuoted(inner); ok {
				candidates = append(candidates, decoded)
			}
		}
		candidates = append(candidates, heredocsOf(value)...)
	}
	var out []string
	seen := map[string]bool{}
	for _, c := range candidates {
		if jsLength(c) >= MinMaskableLength && !seen[c] {
			seen[c] = true
			out = append(out, c)
		}
	}
	return out
}

const (
	minBytesPerContainer    = 16
	containersAlwaysAllowed = 65_536
)

// AssertEngineDocumentDensity refuses a document denser than an engine writes. What a JSON document costs to parse
// is set by how many objects and arrays it holds, not by its size: plans and states hold one per 60 bytes or more,
// so one denser than one per 16 bytes was not written by an engine. Brackets inside strings are skipped.
func AssertEngineDocumentDensity(raw []byte, documentName string) error {
	allowed := float64(containersAlwaysAllowed) + float64(len(raw))/minBytesPerContainer
	containers := 0
	inString := false
	for index := 0; index < len(raw); index++ {
		b := raw[index]
		switch {
		case inString:
			switch b {
			case '\\':
				index++
			case '"':
				inString = false
			}
		case b == '"':
			inString = true
		case b == '{' || b == '[':
			containers++
			if float64(containers) > allowed {
				return ruleViolation("The %s holds far more objects and arrays than a Terraform or OpenTofu %s of its size, so it was refused", documentName, documentName)
			}
		}
	}
	return nil
}
