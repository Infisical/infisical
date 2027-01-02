// Package b64 ports the TS base64 helpers and the decoding rules of Node's
// Buffer.from(s, "base64"), which stored ciphertexts were written against.
package b64

import (
	"encoding/base64"
	"regexp"
)

var (
	stdWithPadding    = regexp.MustCompile(`^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=|[A-Za-z0-9+/]{4})$`)
	stdWithoutPadding = regexp.MustCompile(`^[A-Za-z0-9+/]+$`)
	urlWithPadding    = regexp.MustCompile(`^(?:[A-Za-z0-9_-]{4})*(?:[A-Za-z0-9_-]{2}==|[A-Za-z0-9_-]{3}=|[A-Za-z0-9_-]{4})$`)
	urlWithoutPadding = regexp.MustCompile(`^[A-Za-z0-9_-]+$`)
)

// Options selects the alphabet and whether padding is required. Padding is a
// pointer because its default depends on URLSafe: required for the standard
// alphabet, not allowed for the URL-safe one.
type Options struct {
	URLSafe bool
	Padding *bool
}

// IsBase64 reports whether s is well-formed base64. The empty string is valid.
func IsBase64(s string, opts Options) bool {
	if s == "" {
		return true
	}

	padding := !opts.URLSafe
	if opts.Padding != nil {
		padding = *opts.Padding
	}

	var pattern *regexp.Regexp
	switch {
	case opts.URLSafe && padding:
		pattern = urlWithPadding
	case opts.URLSafe:
		pattern = urlWithoutPadding
	case padding:
		pattern = stdWithPadding
	default:
		pattern = stdWithoutPadding
	}

	return (!padding || len(s)%4 == 0) && pattern.MatchString(s)
}

// SizeInBytes is the number of bytes s decodes to under Node's rules.
func SizeInBytes(s string) int {
	return len(DecodeLenient(s))
}

// DecodeLenient decodes like Node's Buffer.from(s, "base64"): it accepts the
// standard and URL-safe alphabets mixed, skips any other character, stops at
// the first '=' and drops a trailing partial group. It never fails.
func DecodeLenient(s string) []byte {
	sextets := make([]byte, 0, len(s))
	for i := 0; i < len(s); i++ {
		c := s[i]
		if c == '=' {
			break
		}
		switch {
		case c >= 'A' && c <= 'Z', c >= 'a' && c <= 'z', c >= '0' && c <= '9':
			sextets = append(sextets, c)
		case c == '+' || c == '-':
			sextets = append(sextets, '+')
		case c == '/' || c == '_':
			sextets = append(sextets, '/')
		}
	}
	if len(sextets)%4 == 1 {
		sextets = sextets[:len(sextets)-1]
	}

	out := make([]byte, base64.RawStdEncoding.DecodedLen(len(sextets)))
	n, _ := base64.RawStdEncoding.Decode(out, sextets) //nolint:errcheck // sextets was filtered to the alphabet above, so Decode cannot fail
	return out[:n]
}

// Encode is standard padded base64, Node's buffer.toString("base64").
func Encode(b []byte) string {
	return base64.StdEncoding.EncodeToString(b)
}
