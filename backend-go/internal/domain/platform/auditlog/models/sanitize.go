package models

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
)

// Free text headed for the audit log is cleaned of control characters, ANSI escapes, bidi
// overrides and invisible formatting characters: all valid JSON, but they corrupt terminals, CSV
// exports and SIEMs. Tabs and line feeds stay. Spec: backend/src/lib/validator/log-safe-text.ts.
var (
	// The OSC terminator is required, or an unterminated `ESC ]` would match to the end and wipe
	// the rest of the value.
	ansiEscape         = regexp.MustCompile("\x1b(?:\\[[0-?]*[\\x20-\\x2f]*[\\x40-\\x7e]|\\][^\x07\x1b]*(?:\x07|\x1b\\\\)|[\\x40-\\x5a\\x5c-\\x5f])")
	lineBreakVariants  = regexp.MustCompile("\r\n?|[\u2028\u2029]")
	verticalWhitespace = regexp.MustCompile(`[\v\f]`)
	// Every format character except ZWNJ/ZWJ (real text in emoji and several scripts), C0/C1
	// controls except tab and LF, the line/paragraph separators and the tags block.
	sinkUnsafe = regexp.MustCompile(`[^\P{Cf}\x{200C}\x{200D}]|[\x00-\x08\x0b-\x1f\x7f-\x{9f}\x{2028}\x{2029}\x{E0000}-\x{E007F}]`)
)

func isCleanText(value string) bool { return !sinkUnsafe.MatchString(value) }

// SanitizeText strips what must not reach the log from one string.
func SanitizeText(value string) string {
	if isCleanText(value) {
		return value
	}
	// Whole escape sequences first, otherwise dropping ESC alone leaves the rest as visible text.
	value = ansiEscape.ReplaceAllString(value, "")
	value = lineBreakVariants.ReplaceAllString(value, "\n")
	value = verticalWhitespace.ReplaceAllString(value, " ")
	return sinkUnsafe.ReplaceAllString(value, "")
}

// maxPayloadDepth bounds how deep stored metadata nests: a request can nest JSON thousands of
// levels deep in a few kilobytes, and a row like that fails in the driver or a consumer on every
// retry, holding back everything queued behind it.
const maxPayloadDepth = 100

const cutPayloadNote = "Truncated: nested more than 100 levels deep"

// sanitizePayload cleans every string in decoded JSON, keys included, and replaces containers
// nested deeper than maxPayloadDepth with a note. depth is the depth of value's parent container.
func sanitizePayload(value any, depth int) any {
	switch v := value.(type) {
	case string:
		return SanitizeText(v)
	case []any:
		if depth == maxPayloadDepth {
			return cutPayloadNote
		}
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = sanitizePayload(item, depth+1)
		}
		return out
	case map[string]any:
		if depth == maxPayloadDepth {
			return cutPayloadNote
		}
		return sanitizeObject(v, depth)
	default:
		return value
	}
}

func sanitizeObject(object map[string]any, depth int) map[string]any {
	out := make(map[string]any, len(object))
	var unclean []string
	for key, value := range object {
		if isCleanText(key) {
			out[key] = sanitizePayload(value, depth+1)
		} else {
			unclean = append(unclean, key)
		}
	}
	// Clean keys claimed their names first, so a look-alike `email` with a zero-width space cannot
	// take the name from the real field; it gets a suffix instead of being lost.
	sort.Strings(unclean)
	nextSuffix := map[string]int{}
	for _, key := range unclean {
		name := SanitizeText(key)
		if _, taken := out[name]; taken {
			suffix := max(nextSuffix[name], 2)
			for {
				if _, taken := out[name+"~"+strconv.Itoa(suffix)]; !taken {
					break
				}
				suffix++
			}
			nextSuffix[name] = suffix + 1
			name = name + "~" + strconv.Itoa(suffix)
		}
		out[name] = sanitizePayload(object[key], depth+1)
	}
	return out
}

// fitTextColumn cuts a value to what Postgres' varchar(255) holds, counted in code points.
func fitTextColumn(value string) string {
	const maxLength = 255
	if len(value) <= maxLength {
		return value
	}
	runes := []rune(value)
	if len(runes) <= maxLength {
		return value
	}
	return strings.ToValidUTF8(string(runes[:maxLength]), "")
}
