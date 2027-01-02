package models

import (
	"fmt"
	"sort"
	"strings"
)

// MinMaskableLength is the shortest value worth masking: below it, masking would turn common text into redactions.
// Matches the gateway run-log masker's threshold so the plan and state summaries hide exactly the values the log
// does.
const MinMaskableLength = 4

// borderTable is the Knuth-Morris-Pratt table: the longest proper prefix of each prefix of secret that is also its
// suffix.
func borderTable(secret string) []int {
	borders := make([]int, len(secret))
	for index, length := 1, 0; index < len(secret); {
		switch {
		case secret[index] == secret[length]:
			length++
			borders[index] = length
			index++
		case length > 0:
			length = borders[length-1]
		default:
			index++
		}
	}
	return borders
}

// addRangesOf adds the ranges secret covers in text, joining overlapping matches as they are found so a long run of
// them is one range. The native search finds the first match; the table is built only for text that has one.
func addRangesOf(text, secret string, ranges [][2]int) [][2]int {
	first := strings.Index(text, secret)
	if first == -1 {
		return ranges
	}
	ranges = append(ranges, [2]int{first, first + len(secret)})
	last := len(ranges) - 1
	borders := borderTable(secret)
	for index, matched := first+len(secret), borders[len(secret)-1]; index < len(text); {
		switch {
		case text[index] == secret[matched]:
			matched++
			index++
			if matched == len(secret) {
				at := index - matched
				if at < ranges[last][1] {
					ranges[last][1] = index
				} else {
					ranges = append(ranges, [2]int{at, index})
					last = len(ranges) - 1
				}
				matched = borders[matched-1]
			}
		case matched > 0:
			matched = borders[matched-1]
		default:
			index++
		}
	}
	return ranges
}

// MaskSecretsInText replaces every occurrence of every secret with replacement. All occurrences are found in the
// original text first and overlapping ones are replaced as one, so a secret that overlaps another is hidden whole.
// An empty secret would match between every character, so it is skipped.
func MaskSecretsInText(text string, secrets []string, replacement string) string {
	var ranges [][2]int
	for _, secret := range secrets {
		if secret != "" {
			ranges = addRangesOf(text, secret, ranges)
		}
	}
	if len(ranges) == 0 {
		return text
	}
	sort.SliceStable(ranges, func(a, b int) bool { return ranges[a][0] < ranges[b][0] })
	var masked strings.Builder
	cursor := 0
	for index := 0; index < len(ranges); {
		start, end := ranges[index][0], ranges[index][1]
		for index++; index < len(ranges) && ranges[index][0] < end; index++ {
			end = max(end, ranges[index][1])
		}
		masked.WriteString(text[cursor:start])
		masked.WriteString(replacement)
		cursor = end
	}
	masked.WriteString(text[cursor:])
	return masked.String()
}

// NewEscapedTextMasker masks text that holds values in quoted, escaped form (a resource address, a JSON value already
// turned into text). A secret with a quote, backslash or newline appears there only escaped, so its escaped form is
// masked as well as its plain one.
func NewEscapedTextMasker(secrets []string, replacement string) func(string) string {
	if len(secrets) == 0 {
		return func(text string) string { return text }
	}
	var forms []string
	seen := map[string]bool{}
	add := func(s string) {
		if !seen[s] {
			seen[s] = true
			forms = append(forms, s)
		}
	}
	for _, s := range secrets {
		add(s)
	}
	for _, s := range secrets {
		quoted := StringifyJSON(s)
		add(string(quoted[1 : len(quoted)-1]))
	}
	return func(text string) string { return MaskSecretsInText(text, forms, replacement) }
}

// MaskSecretsInValue replaces every occurrence of a sensitive value inside a decoded JSON value. It runs on the
// parsed value, not the raw bytes, so a value that was JSON-escaped in the document still matches. Keys are masked
// too, since a secret used in for_each or as a map key becomes one, and a number is replaced whole when its digits
// hold a secret.
func MaskSecretsInValue(value any, secrets []string, replacement string) any {
	if len(secrets) == 0 {
		return value
	}
	switch v := value.(type) {
	case string:
		return MaskSecretsInText(v, secrets, replacement)
	case float64:
		text := JSNumberString(v)
		if MaskSecretsInText(text, secrets, replacement) == text {
			return v
		}
		return replacement
	case []any:
		out := make([]any, len(v))
		for i, item := range v {
			out[i] = MaskSecretsInValue(item, secrets, replacement)
		}
		return out
	case *JSONObject:
		masked := NewJSONObject()
		nextSuffix := map[string]int{}
		for _, key := range v.keys {
			base := MaskSecretsInText(key, secrets, replacement)
			// A key masked to the same text as another would otherwise overwrite that entry and drop it from what a
			// reviewer sees. Each base resumes from its last suffix.
			maskedKey := base
			suffix, ok := nextSuffix[base]
			if !ok {
				suffix = 2
			}
			for ; masked.Has(maskedKey); suffix++ {
				maskedKey = fmt.Sprintf("%s (%d)", base, suffix)
			}
			if maskedKey != base {
				nextSuffix[base] = suffix
			}
			masked.Set(maskedKey, MaskSecretsInValue(v.values[key], secrets, replacement))
		}
		return masked
	default:
		return value
	}
}
