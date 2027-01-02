// Package models holds a user's second factors: the authenticator app and the recovery codes.
package models

import (
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha1" //nolint:gosec // RFC 6238 authenticator apps use HMAC-SHA1
	"crypto/subtle"
	"encoding/base32"
	"encoding/binary"
	"fmt"
	"strings"
	"time"

	"github.com/infisical/api/internal/platform/errutil"
)

const (
	totpStep        = 30 * time.Second
	totpDigits      = 6
	totpSecretBytes = 10
	// totpWindow accepts the code before and after the current one, so a phone clock a little off still works.
	totpWindow = 1
	totpIssuer = "Infisical"
)

var totpEncoding = base32.StdEncoding.WithPadding(base32.NoPadding)

// Cipher is the root key's encryption; a factor never holds a key.
type Cipher interface {
	EncryptWithRootKey(plaintext []byte) ([]byte, error)
	DecryptWithRootKey(ciphertext []byte) ([]byte, error)
}

type TotpRecord struct {
	ID              string
	UserID          string
	EncryptedSecret []byte
	IsVerified      bool
}

// TotpFactor is an authenticator app: a secret, kept encrypted, that the user proves they hold before it counts.
type TotpFactor struct{ rec TotpRecord }

func RestoreTotp(rec TotpRecord) *TotpFactor { return &TotpFactor{rec: rec} }

func (f *TotpFactor) Record() TotpRecord { return f.rec }
func (f *TotpFactor) IsVerified() bool   { return f.rec.IsVerified }

// NewTotpSecret is a fresh secret, encrypted, as an authenticator app's enrollment stores it.
func NewTotpSecret(cipher Cipher) ([]byte, error) {
	raw := make([]byte, totpSecretBytes)
	_, _ = rand.Read(raw)
	return cipher.EncryptWithRootKey([]byte(totpEncoding.EncodeToString(raw)))
}

func (f *TotpFactor) Secret(cipher Cipher) (string, error) {
	secret, err := cipher.DecryptWithRootKey(f.rec.EncryptedSecret)
	if err != nil {
		return "", errutil.InternalServer("Failed to decrypt the authenticator secret").WithErr(err)
	}
	return string(secret), nil
}

// KeyURI is the otpauth:// link an authenticator app scans.
func (f *TotpFactor) KeyURI(username string, cipher Cipher) (string, error) {
	secret, err := f.Secret(cipher)
	if err != nil {
		return "", err
	}
	return fmt.Sprintf("otpauth://totp/%s:%s?secret=%s&period=%d&digits=%d&algorithm=SHA1&issuer=%s",
		encodeURIComponent(totpIssuer), encodeURIComponent(username), secret, int(totpStep.Seconds()), totpDigits,
		encodeURIComponent(totpIssuer)), nil
}

func (f *TotpFactor) Matches(code string, now time.Time, cipher Cipher) (bool, error) {
	secret, err := f.Secret(cipher)
	if err != nil {
		return false, err
	}
	return TotpMatches(secret, code, now), nil
}

func (f *TotpFactor) AssertVerified() error {
	if !f.rec.IsVerified {
		return errutil.BadRequest("TOTP configuration has not been verified")
	}
	return nil
}

func (f *TotpFactor) MarkVerified() error {
	if f.rec.IsVerified {
		return errutil.BadRequest("TOTP configuration has already been verified")
	}
	f.rec.IsVerified = true
	return nil
}

// TotpMatches checks a code against a base32 secret within the accepted window.
func TotpMatches(secret, code string, now time.Time) bool {
	key, err := totpEncoding.DecodeString(strings.ToUpper(strings.TrimRight(secret, "=")))
	if err != nil || len(code) != totpDigits {
		return false
	}
	counter := now.Unix() / int64(totpStep.Seconds())
	for offset := int64(-totpWindow); offset <= totpWindow; offset++ {
		if subtle.ConstantTimeCompare([]byte(TotpCode(key, counter+offset)), []byte(code)) == 1 {
			return true
		}
	}
	return false
}

// TotpCode is the RFC 4226 code for one time step.
func TotpCode(key []byte, counter int64) string {
	var msg [8]byte
	binary.BigEndian.PutUint64(msg[:], uint64(counter)) //nolint:gosec // time steps are positive
	mac := hmac.New(sha1.New, key)
	mac.Write(msg[:])
	sum := mac.Sum(nil)
	offset := sum[len(sum)-1] & 0x0f
	value := binary.BigEndian.Uint32(sum[offset:offset+4]) & 0x7fffffff
	return fmt.Sprintf("%0*d", totpDigits, value%1_000_000)
}

// TotpCodeAt is the code an authenticator app shows for the secret at a time.
func TotpCodeAt(secret string, now time.Time) (string, error) {
	key, err := totpEncoding.DecodeString(strings.ToUpper(secret))
	if err != nil {
		return "", err
	}
	return TotpCode(key, now.Unix()/int64(totpStep.Seconds())), nil
}

// encodeURIComponent escapes like JavaScript's, which the authenticator link was built with.
func encodeURIComponent(value string) string {
	var b strings.Builder
	for _, c := range []byte(value) {
		switch {
		case c >= 'a' && c <= 'z', c >= 'A' && c <= 'Z', c >= '0' && c <= '9', strings.IndexByte("-_.!~*'()", c) >= 0:
			b.WriteByte(c)
		default:
			fmt.Fprintf(&b, "%%%02X", c)
		}
	}
	return b.String()
}
