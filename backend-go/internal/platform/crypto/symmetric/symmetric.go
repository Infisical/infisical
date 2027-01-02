// Package symmetric is AES-256-GCM with the two key encodings the TS backend
// stores ciphertext under. Every value crosses the boundary as base64 text
// split into ciphertext, IV and tag, the shape of the database columns.
package symmetric

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
	"fmt"

	"github.com/infisical/api/internal/platform/crypto/b64"
	"github.com/infisical/api/internal/platform/crypto/internal/nodeutf8"
)

const (
	// Algorithm is the value stored in the "algorithm" columns.
	Algorithm = "aes-256-gcm"

	keySize = 32
	tagSize = 16
	// Base64-key ciphertexts use the standard 96-bit GCM nonce.
	ivSizeBase64Key = 12
	// Raw-key ciphertexts have always been written with a 128-bit nonce.
	ivSizeRawKey = 16
)

// KeySize names the two key encodings, using the TS enum values.
type KeySize string

const (
	// Bits128 is the legacy encoding: the key is used byte for byte. It is
	// named after 32-character hex keys, whose text form is 32 bytes carrying
	// 128 bits of entropy.
	Bits128 KeySize = "128-bits"
	// Bits256 keys are base64 text decoding to 32 bytes.
	Bits256 KeySize = "256-bits"
)

var ErrInvalidKeyLength = errors.New("Invalid key length") //nolint:staticcheck // message matches the TS backend

// Encrypted is a ciphertext with every part base64 encoded.
type Encrypted struct {
	Ciphertext string
	IV         string
	Tag        string
}

// EncryptWithBase64Key is the Bits256 mode.
func EncryptWithBase64Key(plaintext, base64Key string) (Encrypted, error) {
	return encrypt(plaintext, b64.DecodeLenient(base64Key), ivSizeBase64Key)
}

// EncryptWithRawKey is the Bits128 mode. Text keys are passed as their UTF-8 bytes.
func EncryptWithRawKey(plaintext string, key []byte) (Encrypted, error) {
	return encrypt(plaintext, key, ivSizeRawKey)
}

// DecryptWithBase64Key is the Bits256 mode.
func DecryptWithBase64Key(enc Encrypted, base64Key string) (string, error) {
	return decrypt(enc, b64.DecodeLenient(base64Key))
}

// DecryptWithRawKey is the Bits128 mode.
func DecryptWithRawKey(enc Encrypted, key []byte) (string, error) {
	return decrypt(enc, key)
}

func encrypt(plaintext string, key []byte, ivSize int) (Encrypted, error) {
	iv := make([]byte, ivSize)
	// crypto/rand.Read never returns an error; it aborts the process if the OS source fails.
	_, _ = rand.Read(iv)

	gcm, err := newGCM(key, ivSize)
	if err != nil {
		return Encrypted{}, err
	}

	sealed := gcm.Seal(nil, iv, []byte(plaintext), nil)
	tagStart := len(sealed) - tagSize
	return Encrypted{
		Ciphertext: b64.Encode(sealed[:tagStart]),
		IV:         b64.Encode(iv),
		Tag:        b64.Encode(sealed[tagStart:]),
	}, nil
}

func decrypt(enc Encrypted, key []byte) (string, error) {
	iv := b64.DecodeLenient(enc.IV)
	tag := b64.DecodeLenient(enc.Tag)
	ciphertext := b64.DecodeLenient(enc.Ciphertext)

	// Node also accepts tags truncated to 4, 8 or 12-15 bytes, a deprecated
	// weakness (DEP0182) that is not carried over: encrypt only ever writes
	// 16-byte tags.
	if len(tag) != tagSize {
		return "", fmt.Errorf("Invalid authentication tag length: %d", len(tag)) //nolint:staticcheck // message matches the TS backend
	}
	gcm, err := newGCM(key, len(iv))
	if err != nil {
		return "", err
	}

	plaintext, err := gcm.Open(nil, iv, append(ciphertext, tag...), nil)
	if err != nil {
		return "", errors.New("Unsupported state or unable to authenticate data") //nolint:staticcheck // message matches the TS backend
	}
	return nodeutf8.Decode(plaintext), nil
}

func newGCM(key []byte, ivSize int) (cipher.AEAD, error) {
	if len(key) != keySize {
		return nil, ErrInvalidKeyLength
	}
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	if ivSize == ivSizeBase64Key {
		return cipher.NewGCM(block)
	}
	if ivSize == 0 {
		return nil, errors.New("Invalid initialization vector") //nolint:staticcheck // message matches the TS backend
	}
	return cipher.NewGCMWithNonceSize(block, ivSize)
}
