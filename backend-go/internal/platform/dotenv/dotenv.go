// Package dotenv reads and writes the KEY=value file format Infisical hands to tools that take an
// env file. Values that a reader could misparse are double-quoted with \\, \", \n and \r escapes.
package dotenv

import (
	"fmt"
	"strings"
)

// Entry is one variable. Serialize takes a slice rather than a map so the output order is the
// caller's.
type Entry struct {
	Key   string
	Value string
}

var (
	valueEscaper   = strings.NewReplacer(`\`, `\\`, `"`, `\"`, "\n", `\n`, "\r", `\r`)
	valueUnescaper = strings.NewReplacer(`\\`, `\`, `\"`, `"`, `\n`, "\n", `\r`, "\r")
)

func escapeValue(value string) string {
	if strings.ContainsAny(value, "\n\r\"\\#=") || value != trimJSWhitespace(value) {
		return `"` + valueEscaper.Replace(value) + `"`
	}
	return value
}

func unescapeValue(raw string) string {
	if len(raw) >= 2 && strings.HasPrefix(raw, `"`) && strings.HasSuffix(raw, `"`) {
		return valueUnescaper.Replace(raw[1 : len(raw)-1])
	}
	return raw
}

// Serialize joins the entries with newlines. A key that is empty or holds '=', CR or LF is
// refused, because it would change which variables a reader sees.
func Serialize(entries []Entry) (string, error) {
	lines := make([]string, len(entries))
	for i, entry := range entries {
		if entry.Key == "" || strings.ContainsAny(entry.Key, "\n\r=") {
			return "", fmt.Errorf("Invalid environment variable name: %s", entry.Key) //nolint:staticcheck // message matches the TypeScript error callers surface
		}
		lines[i] = entry.Key + "=" + escapeValue(entry.Value)
	}
	return strings.Join(lines, "\n"), nil
}

// Parse returns the variables in file order, skipping blank lines, comments and lines without '='.
// A key that appears twice keeps its first position and its last value.
func Parse(content string) []Entry {
	var entries []Entry
	position := map[string]int{}

	for line := range strings.SplitSeq(content, "\n") {
		trimmed := trimJSWhitespace(line)
		if trimmed == "" || strings.HasPrefix(trimmed, "#") {
			continue
		}
		rawKey, rawValue, found := strings.Cut(line, "=")
		if !found {
			continue
		}
		entry := Entry{Key: trimJSWhitespace(rawKey), Value: unescapeValue(rawValue)}
		if i, seen := position[entry.Key]; seen {
			entries[i] = entry
			continue
		}
		position[entry.Key] = len(entries)
		entries = append(entries, entry)
	}
	return entries
}

// ParseMap is Parse for callers that do not need the order.
func ParseMap(content string) map[string]string {
	vars := map[string]string{}
	for _, entry := range Parse(content) {
		vars[entry.Key] = entry.Value
	}
	return vars
}

// trimJSWhitespace is String.prototype.trim, whose whitespace set is wider than strings.TrimSpace's
// (it includes U+FEFF), so a value round-trips the same way it does through the TypeScript backend.
func trimJSWhitespace(s string) string {
	return strings.TrimFunc(s, isJSWhitespace)
}

func isJSWhitespace(r rune) bool {
	switch r {
	case '\t', '\n', '\v', '\f', '\r', ' ', 0x00A0, 0x1680, 0x2028, 0x2029, 0x202F, 0x205F, 0x3000, 0xFEFF:
		return true
	}
	return r >= 0x2000 && r <= 0x200A
}
