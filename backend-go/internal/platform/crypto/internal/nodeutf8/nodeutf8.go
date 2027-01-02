// Package nodeutf8 decodes bytes to text the way Node's
// Buffer.toString("utf8") does, so plaintext that is not UTF-8 decrypts to
// the same string in both backends.
package nodeutf8

import (
	"strings"
	"unicode/utf8"
)

const replacement = "\uFFFD"

// Decode replaces every maximal ill-formed subsequence with one U+FFFD (the
// WHATWG decoder). strings.ToValidUTF8 would collapse a whole run of bad
// bytes into one, and a rune conversion would emit one per byte of a
// truncated sequence.
func Decode(b []byte) string {
	if utf8.Valid(b) {
		return string(b)
	}
	var out strings.Builder
	out.Grow(len(b))
	for i := 0; i < len(b); {
		lead := b[i]
		if lead < 0x80 {
			out.WriteByte(lead)
			i++
			continue
		}
		// The second byte's range depends on the lead so that overlong forms,
		// surrogates and values past U+10FFFF stop at the lead byte.
		continuations, lower, upper := 0, byte(0x80), byte(0xBF)
		switch {
		case lead >= 0xC2 && lead <= 0xDF:
			continuations = 1
		case lead == 0xE0:
			continuations, lower = 2, 0xA0
		case lead == 0xED:
			continuations, upper = 2, 0x9F
		case lead >= 0xE1 && lead <= 0xEF:
			continuations = 2
		case lead == 0xF0:
			continuations, lower = 3, 0x90
		case lead == 0xF4:
			continuations, upper = 3, 0x8F
		case lead >= 0xF1 && lead <= 0xF3:
			continuations = 3
		}
		end := i + 1
		for end < len(b) && end-i <= continuations && b[end] >= lower && b[end] <= upper {
			end++
			lower, upper = 0x80, 0xBF
		}
		if continuations > 0 && end-i == continuations+1 {
			out.Write(b[i:end])
		} else {
			out.WriteString(replacement)
		}
		i = end
	}
	return out.String()
}
