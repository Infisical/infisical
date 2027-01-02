package models

import (
	"strings"
	"unicode"
)

// DefaultName is the name a CA created without one gets: the first 16 characters of its friendly name
// (or DN) and a random suffix, slugified the way @sindresorhus/slugify does it.
func DefaultName(friendlyNameOrDN, randomSuffix string) string {
	prefix := []rune(friendlyNameOrDN)
	if len(prefix) > 16 {
		prefix = prefix[:16]
	}
	return slugify(string(prefix) + "-" + randomSuffix)
}

// slugify splits camelCase, lowercases, and turns each run of characters other than ASCII letters
// and digits into one dash; non-ASCII letters are dropped rather than transliterated.
func slugify(name string) string {
	var b strings.Builder
	runes := []rune(name)
	pendingDash := false
	for i, r := range runes {
		isAlnum := r < unicode.MaxASCII && (unicode.IsLetter(r) || unicode.IsDigit(r))
		if !isAlnum {
			pendingDash = b.Len() > 0
			continue
		}
		startsWord := unicode.IsUpper(r) && i > 0 && (unicode.IsLower(runes[i-1]) || unicode.IsDigit(runes[i-1]))
		if (pendingDash || startsWord) && b.Len() > 0 {
			b.WriteByte('-')
		}
		pendingDash = false
		b.WriteRune(unicode.ToLower(r))
	}
	return b.String()
}
