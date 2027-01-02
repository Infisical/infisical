// Package kdf holds the key derivations shared across the backend: HKDF
// sub-keys of the root key and the Argon2id profile used for user keys and
// legacy blind indexes.
package kdf

import (
	"crypto/hkdf"
	"crypto/sha256"
	"encoding/base64"

	"golang.org/x/crypto/argon2"
)

const (
	cookieSigningKeyContext = "infisical-cookie-signing-key-v1"
	derivedKeySize          = 32

	argon2Time      = 3
	argon2MemoryKiB = 65536
	argon2Threads   = 1
)

// HKDFSHA256 derives size bytes from key with an empty salt and the given
// context string, which is how every root-key sub-key is separated.
func HKDFSHA256(key []byte, context string, size int) ([]byte, error) {
	return hkdf.Key(sha256.New, key, nil, context, size)
}

// DeriveCookieSigningKey returns the base64 cookie secret derived from the
// 32-byte root encryption key.
func DeriveCookieSigningKey(rootEncryptionKey []byte) (string, error) {
	derived, err := HKDFSHA256(rootEncryptionKey, cookieSigningKeyContext, derivedKeySize)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(derived), nil
}

// Argon2id32 is Argon2id with the backend's fixed profile (64 MiB, 3 passes,
// 1 lane) and a 32-byte output.
func Argon2id32(password, salt []byte) []byte {
	return argon2.IDKey(password, salt, argon2Time, argon2MemoryKiB, argon2Threads, derivedKeySize)
}
