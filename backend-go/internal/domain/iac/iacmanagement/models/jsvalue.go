package models

import (
	"math"
	"regexp"
	"strconv"
	"strings"
)

// jsDisplay is how the TS spec turns a document value into text: a string as it is, anything else as JSON
// (absent stays empty).
func jsDisplay(v any, present bool) string {
	if !present {
		return ""
	}
	if s, ok := v.(string); ok {
		return s
	}
	return string(StringifyJSON(v))
}

// jsTemplate is a value as a JavaScript template literal prints it.
func jsTemplate(v any, present bool) string {
	if !present {
		return "undefined"
	}
	switch t := v.(type) {
	case nil:
		return "null"
	case string:
		return t
	case bool:
		return strconv.FormatBool(t)
	case float64:
		return JSNumberString(t)
	case []any:
		parts := make([]string, len(t))
		for i, item := range t {
			if item != nil {
				parts[i] = jsTemplate(item, true)
			}
		}
		return strings.Join(parts, ",")
	default:
		return "[object Object]"
	}
}

// jsLocaleCount formats n as toLocaleString("en-US") does: thousands separated by commas.
func jsLocaleCount(n int) string {
	s := strconv.Itoa(n)
	negative := strings.HasPrefix(s, "-")
	s = strings.TrimPrefix(s, "-")
	var b strings.Builder
	for i, c := range s {
		if i > 0 && (len(s)-i)%3 == 0 {
			b.WriteByte(',')
		}
		b.WriteRune(c)
	}
	if negative {
		return "-" + b.String()
	}
	return b.String()
}

// jsSliceUnits cuts s to its first n UTF-16 units, as String.prototype.slice(0, n) does.
func jsSliceUnits(s string, n int) string {
	count := 0
	for i, r := range s {
		width := 1
		if r >= 0x10000 {
			width = 2
		}
		if count+width > n {
			return s[:i]
		}
		count += width
	}
	return s
}

func isInteger(f float64) bool { return f == math.Trunc(f) && !math.IsInf(f, 0) }

var quotedProvider = regexp.MustCompile(`"([^"]+)"`)

// providerName turns provider["registry.opentofu.org/hashicorp/random"] into hashicorp/random.
func providerName(provider string) string {
	quoted := provider
	if m := quotedProvider.FindStringSubmatch(provider); m != nil {
		quoted = m[1]
	}
	parts := strings.Split(quoted, "/")
	if len(parts) > 2 {
		parts = parts[len(parts)-2:]
	}
	return strings.Join(parts, "/")
}
