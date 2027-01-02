// Package totp generates and checks time-based one-time passwords (RFC 6238)
// the way the otplib authenticator used by the TS backend does, so secrets
// enrolled there keep producing the same codes.
//
// Two otplib behaviors go beyond the RFC and are kept because enrolled
// secrets depend on them: base32 decoding never rejects ASCII input, and a
// short secret is repeated to form the HMAC key.
package totp

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // RFC 6238 default; authenticator apps require it
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base32"
	"encoding/binary"
	"errors"
	"fmt"
	"hash"
	"strconv"
	"strings"
	"time"
)

type Algorithm string

const (
	SHA1   Algorithm = "sha1"
	SHA256 Algorithm = "sha256"
	SHA512 Algorithm = "sha512"
)

// ErrInvalidSecret is returned for a secret holding non-ASCII characters.
var ErrInvalidSecret = errors.New("Invalid input - it is not base32 encoded string") //nolint:staticcheck // message matches the TS backend

// Authenticator holds the parameters a secret was enrolled with.
type Authenticator struct {
	Digits    int
	Algorithm Algorithm
	// Step is how long one code lasts.
	Step time.Duration
	// Window is how many steps before and after the current one Verify accepts.
	Window int
}

// Default is what authenticator apps assume: 6 digits, SHA-1, 30 seconds.
var Default = Authenticator{Digits: 6, Algorithm: SHA1, Step: 30 * time.Second}

// UserMFA is Default accepting the codes of the adjacent steps, for users
// whose clock is slightly off.
var UserMFA = Authenticator{Digits: 6, Algorithm: SHA1, Step: 30 * time.Second, Window: 1}

const secretBytes = 10

// GenerateSecret returns a new 16-character base32 secret.
func GenerateSecret() string {
	raw := make([]byte, secretBytes)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(raw)
	// otplib clears the top bit of every byte, leaving 70 bits of entropy.
	for i := range raw {
		raw[i] &= 0x7f
	}
	return base32.StdEncoding.WithPadding(base32.NoPadding).EncodeToString(raw)
}

// base32Values maps characters '0' through DEL to their value; 0xff marks a
// character outside the alphabet.
var base32Values = [80]byte{
	0xff, 0xff, 0x1a, 0x1b, 0x1c, 0x1d, 0x1e, 0x1f,
	0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff, 0xff,
	0xff, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06,
	0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e,
	0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16,
	0x17, 0x18, 0x19, 0xff, 0xff, 0xff, 0xff, 0xff,
	0xff, 0x00, 0x01, 0x02, 0x03, 0x04, 0x05, 0x06,
	0x07, 0x08, 0x09, 0x0a, 0x0b, 0x0c, 0x0d, 0x0e,
	0x0f, 0x10, 0x11, 0x12, 0x13, 0x14, 0x15, 0x16,
	0x17, 0x18, 0x19, 0xff, 0xff, 0xff, 0xff, 0xff,
}

// decodeSecret reads a base32 secret as otplib's decoder does: either case,
// stopping at the first '=', and folding characters outside the alphabet
// into the output instead of rejecting them. Only non-ASCII input fails.
func decodeSecret(secret string) ([]byte, error) {
	decoded := make([]byte, 0, len(secret)*5/8+1)
	shift := 0
	var pending int
	for i := 0; i < len(secret); i++ {
		c := secret[i]
		if c == '=' {
			break
		}
		if c >= 0x80 {
			return nil, ErrInvalidSecret
		}
		digit := 0
		if c >= '0' {
			digit = int(base32Values[c-'0'])
		}

		if shift <= 3 {
			shift = (shift + 5) % 8
			if shift == 0 {
				decoded = append(decoded, byte(pending|digit))
				pending = 0
			} else {
				pending |= 0xff & (digit << (8 - shift))
			}
		} else {
			shift = (shift + 5) % 8
			decoded = append(decoded, byte(pending|digit>>shift))
			pending = 0xff & (digit << (8 - shift))
		}
	}
	return decoded, nil
}

func (a Authenticator) newHash() (newHash func() hash.Hash, digestSize int, err error) {
	switch a.Algorithm {
	case SHA1:
		return sha1.New, 20, nil
	case SHA256:
		return sha256.New, 32, nil
	case SHA512:
		return sha512.New, 64, nil
	default:
		return nil, 0, fmt.Errorf("Expecting algorithm to be one of sha1, sha256, sha512. Received %s.", a.Algorithm) //nolint:staticcheck // message matches the TS backend
	}
}

// hmacKey repeats a short secret toward the digest size. otplib measures the
// secret by its hex length, so only secrets under half the digest size are
// padded, and not always all the way; existing codes depend on that.
func hmacKey(secret []byte, digestSize int) []byte {
	hexLength := 2 * len(secret)
	if hexLength >= digestSize {
		return secret
	}
	key := make([]byte, 0, digestSize)
	for range digestSize - hexLength {
		key = append(key, secret...)
		if len(key) >= digestSize {
			return key[:digestSize]
		}
	}
	return key
}

func (a Authenticator) tokenAt(key []byte, newHash func() hash.Hash, at time.Time) string {
	counter := uint64(at.UnixMilli() / a.Step.Milliseconds()) //nolint:gosec // times before 1970 are not a supported input
	var message [8]byte
	binary.BigEndian.PutUint64(message[:], counter)
	mac := hmac.New(newHash, key)
	mac.Write(message[:])
	digest := mac.Sum(nil)

	offset := digest[len(digest)-1] & 0xf
	binaryCode := binary.BigEndian.Uint32(digest[offset:offset+4]) & 0x7fffffff
	modulus := uint32(1)
	for range a.Digits {
		modulus *= 10
	}
	token := strconv.FormatUint(uint64(binaryCode%modulus), 10)
	if len(token) < a.Digits {
		token = strings.Repeat("0", a.Digits-len(token)) + token
	}
	return token
}

func (a Authenticator) prepare(secret string) (key []byte, newHash func() hash.Hash, err error) {
	if a.Digits < 1 || a.Digits > 9 || a.Step < time.Second {
		return nil, nil, fmt.Errorf("unsupported TOTP parameters: %d digits, %s step", a.Digits, a.Step)
	}
	newHash, digestSize, err := a.newHash()
	if err != nil {
		return nil, nil, err
	}
	raw, err := decodeSecret(secret)
	if err != nil {
		return nil, nil, err
	}
	return hmacKey(raw, digestSize), newHash, nil
}

// Generate returns the code for secret at the given time.
func (a Authenticator) Generate(secret string, at time.Time) (string, error) {
	key, newHash, err := a.prepare(secret)
	if err != nil {
		return "", err
	}
	return a.tokenAt(key, newHash, at), nil
}

// Verify reports whether token is the code for secret at the given time or
// within Window steps of it. Anything but decimal digits is never valid.
func (a Authenticator) Verify(token, secret string, at time.Time) (bool, error) {
	if token == "" {
		return false, nil
	}
	for i := 0; i < len(token); i++ {
		if token[i] < '0' || token[i] > '9' {
			return false, nil
		}
	}
	key, newHash, err := a.prepare(secret)
	if err != nil {
		return false, err
	}
	// Plain comparison, as in otplib: the code is single use and short lived,
	// and the caller rate limits attempts.
	if a.tokenAt(key, newHash, at) == token {
		return true, nil
	}
	for i := 1; i <= a.Window; i++ {
		delta := time.Duration(i) * a.Step
		if a.tokenAt(key, newHash, at.Add(-delta)) == token || a.tokenAt(key, newHash, at.Add(delta)) == token {
			return true, nil
		}
	}
	return false, nil
}

// TimeRemaining returns the whole seconds left before the current code changes.
func (a Authenticator) TimeRemaining(at time.Time) int {
	step := int64(a.Step / time.Second)
	return int(step - at.Unix()%step)
}

// KeyURI builds the otpauth:// URI an authenticator app enrolls from.
func (a Authenticator) KeyURI(accountName, issuer, secret string) string {
	labelPrefix := issuer
	if labelPrefix == "" {
		labelPrefix = accountName
	}
	var uri strings.Builder
	fmt.Fprintf(&uri, "otpauth://totp/%s:%s?secret=%s&period=%d&digits=%d&algorithm=%s",
		encodeURIComponent(labelPrefix), encodeURIComponent(accountName), secret,
		int64(a.Step/time.Second), a.Digits, strings.ToUpper(string(a.Algorithm)))
	if issuer != "" {
		uri.WriteString("&issuer=" + encodeURIComponent(issuer))
	}
	return uri.String()
}

// encodeURIComponent escapes as the JavaScript function does, which leaves
// more characters alone than net/url does.
func encodeURIComponent(s string) string {
	const unreserved = "-_.!~*'()"
	var out strings.Builder
	for i := 0; i < len(s); i++ {
		c := s[i]
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', strings.IndexByte(unreserved, c) >= 0:
			out.WriteByte(c)
		default:
			fmt.Fprintf(&out, "%%%02X", c)
		}
	}
	return out.String()
}
