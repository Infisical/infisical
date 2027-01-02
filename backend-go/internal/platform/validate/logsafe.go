package validate

import (
	"regexp"
	"sort"
	"strconv"
	"strings"
	"unicode/utf8"
)

// Free text headed for audit logs must not carry control characters, ANSI escapes, bidi overrides
// or invisible formatting characters. They are valid JSON but corrupt terminals, CSV exports and
// SIEMs. The API rejects them (ContainsLogUnsafeCharacters), where the caller can fix the input;
// the log sink strips them (SanitizeLogText), where dropping the event would lose the record.
// Line breaks and tabs survive sanitizing because some fields (PAM reasons) are multiline.

// LogUnsafeTextMessage is the validation message for a field that failed ContainsLogUnsafeCharacters.
const LogUnsafeTextMessage = "Value cannot contain control, escape, bidirectional or zero-width characters"

// Every Unicode format character (Cf) except ZWNJ and ZWJ, which are real text in emoji sequences
// and Persian, Arabic and Indic scripts.
const formatExceptJoiners = `[^\P{Cf}\x{200C}\x{200D}]`

// What the sink removes: everything unsafe except tab and LF, which stay as typed.
const sinkUnsafe = formatExceptJoiners + `|[\x00-\x08\x0b-\x1f\x7f-\x{9f}\x{2028}\x{2029}\x{E0000}-\x{E007F}]`

var (
	// The OSC terminator is required: were it optional, an unterminated `ESC ]` would match to the
	// end and wipe the rest of the value. The single-character branch matches `]` but not `[`, so
	// CSI goes first.
	//nolint:gocritic // [ -/] is the intermediate-byte range of an ANSI sequence, 0x20 to 0x2F
	ansiEscapePattern = regexp.MustCompile("\x1b(?:\\[[0-?]*[ -/]*[@-~]|\\][^\x07\x1b]*(?:\x07|\x1b\\\\)|[@-Z\\\\-_])")
	// A bare CR lets text overwrite the line in a terminal, and JSON does not escape U+2028/U+2029.
	lineBreakVariants  = regexp.MustCompile(`\r\n?|[\x{2028}\x{2029}]`)
	verticalWhitespace = regexp.MustCompile(`[\v\f]`)

	unsafeSingleLine = regexp.MustCompile(formatExceptJoiners + `|[\x00-\x1f\x7f-\x{9f}\x{2028}\x{2029}\x{E0000}-\x{E007F}]`)
	// Multiline fields allow tab, LF, CR and U+2028/U+2029; the sink turns the last three into LF.
	unsafeMultiline = regexp.MustCompile(formatExceptJoiners + `|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x{9f}\x{E0000}-\x{E007F}]`)
	sinkUnsafeChars = regexp.MustCompile(sinkUnsafe)
)

// Invalid UTF-8 is checked separately because regexp reads it as U+FFFD and cannot see it, and
// Postgres jsonb rejects it, which would fail a whole audit batch.
func isLogClean(value string) bool {
	return utf8.ValidString(value) && !sinkUnsafeChars.MatchString(value)
}

// ContainsLogUnsafeCharacters reports whether a single-line field must be rejected.
func ContainsLogUnsafeCharacters(value string) bool {
	return !utf8.ValidString(value) || unsafeSingleLine.MatchString(value)
}

// ContainsLogUnsafeCharactersMultiline is ContainsLogUnsafeCharacters for textarea fields.
func ContainsLogUnsafeCharactersMultiline(value string) bool {
	return !utf8.ValidString(value) || unsafeMultiline.MatchString(value)
}

// SanitizeLogText removes what ContainsLogUnsafeCharacters rejects, keeping tabs and line breaks.
func SanitizeLogText(value string) string {
	if isLogClean(value) {
		return value
	}
	value = strings.ToValidUTF8(value, "")
	// Whole escape sequences first: dropping ESC alone would leave the rest as visible text.
	value = ansiEscapePattern.ReplaceAllString(value, "")
	value = lineBreakVariants.ReplaceAllString(value, "\n")
	value = verticalWhitespace.ReplaceAllString(value, " ")
	return sinkUnsafeChars.ReplaceAllString(value, "")
}

// SanitizeLogPayload cleans every string in a decoded JSON value (map[string]any, []any and
// scalars), keys included, since flattening exporters show both. Nesting is kept however deep: it
// is legitimate (an IdP's claims), so bounding depth is the caller's job. A clean payload is
// returned as is; otherwise the result is a copy and the input is not modified.
func SanitizeLogPayload(payload any) any {
	if isPayloadClean(payload) {
		return payload
	}
	return sanitizePayloadNode(payload)
}

func isPayloadClean(payload any) bool {
	pending := []any{payload}
	for len(pending) > 0 {
		node := pending[len(pending)-1]
		pending = pending[:len(pending)-1]
		switch typed := node.(type) {
		case string:
			if !isLogClean(typed) {
				return false
			}
		case []any:
			pending = append(pending, typed...)
		case map[string]any:
			for key, value := range typed {
				if !isLogClean(key) {
					return false
				}
				pending = append(pending, value)
			}
		}
	}
	return true
}

func sanitizePayloadNode(node any) any {
	switch typed := node.(type) {
	case string:
		return SanitizeLogText(typed)
	case []any:
		items := make([]any, len(typed))
		for i, item := range typed {
			items[i] = sanitizePayloadNode(item)
		}
		return items
	case map[string]any:
		return sanitizePayloadObject(typed)
	default:
		return node
	}
}

// sanitizePayloadObject lets clean keys claim their names first. Otherwise a look-alike `email`
// with a zero-width space could take the name and push the real field to `email~2`. Two keys that
// clean up to the same string both survive: the later one gets a ~N suffix. Dirty keys are visited
// in sorted order so the suffixes are the same on every run.
func sanitizePayloadObject(source map[string]any) map[string]any {
	target := make(map[string]any, len(source))
	var dirtyKeys []string
	for key, value := range source {
		if isLogClean(key) {
			target[key] = sanitizePayloadNode(value)
		} else {
			dirtyKeys = append(dirtyKeys, key)
		}
	}
	sort.Strings(dirtyKeys)

	// nextSuffix resumes each search where the last one stopped. Restarting at 2 is quadratic, and
	// the keys are user input (OIDC claims), so thousands of look-alikes would stall the audit queue.
	nextSuffix := map[string]int{}
	for _, dirtyKey := range dirtyKeys {
		key := SanitizeLogText(dirtyKey)
		if _, taken := target[key]; taken {
			suffix := nextSuffix[key]
			if suffix == 0 {
				suffix = 2
			}
			for {
				if _, taken := target[key+"~"+strconv.Itoa(suffix)]; !taken {
					break
				}
				suffix++
			}
			nextSuffix[key] = suffix + 1
			key = key + "~" + strconv.Itoa(suffix)
		}
		target[key] = sanitizePayloadNode(source[dirtyKey])
	}
	return target
}
