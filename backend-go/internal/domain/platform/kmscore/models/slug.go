package models

import (
	"strings"
	"unicode"
)

// slugify ports what KMS key names need from @sindresorhus/slugify: camelCase
// is split, everything is lowercased, and each run of characters other than
// ASCII letters and digits becomes one dash. Non-ASCII letters are dropped
// rather than transliterated.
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

const generatedNameAlphabet = "0123456789abcdefghijklmnopqrstuvwxyz"

func generatedKeyName() (string, error) {
	random, err := randomBytes(8)
	if err != nil {
		return "", err
	}
	name := make([]byte, len(random))
	for i, b := range random {
		name[i] = generatedNameAlphabet[int(b)%len(generatedNameAlphabet)]
	}
	return slugify(string(name)), nil
}

// SlugifiedKeyName is the name a key is stored under when the caller asks for name.
func SlugifiedKeyName(name string) string { return slugify(name) }
