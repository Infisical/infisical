// Package nanoid generates the short alphanumeric ids the TS backend builds
// with nanoid's customAlphabet.
package nanoid

import "crypto/rand"

const (
	alphaNumericAlphabet = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz"
	// DefaultSize is the length alphaNumericNanoId() returns when called without one.
	DefaultSize = 10
	// 62 symbols need 6 bits; bytes masked to 6 bits that land on 62 or 63 are redrawn.
	alphabetMask = 63
)

// AlphaNumeric returns a random string of size characters drawn uniformly
// from 0-9A-Za-z. A size of zero or less yields the empty string.
func AlphaNumeric(size int) string {
	if size <= 0 {
		return ""
	}

	id := make([]byte, 0, size)
	buf := make([]byte, size*2)
	for {
		// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
		_, _ = rand.Read(buf)
		for _, b := range buf {
			idx := int(b & alphabetMask)
			if idx >= len(alphaNumericAlphabet) {
				continue
			}
			id = append(id, alphaNumericAlphabet[idx])
			if len(id) == size {
				return string(id)
			}
		}
	}
}

// New returns an id of DefaultSize characters.
func New() string {
	return AlphaNumeric(DefaultSize)
}
