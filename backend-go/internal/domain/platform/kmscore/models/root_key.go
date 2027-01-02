package models

import (
	"crypto/hkdf"
	"crypto/sha256"
	"crypto/subtle"
	"encoding/base64"
)

const (
	rootKeyLength           = 32
	cookieSigningKeyContext = "infisical-cookie-signing-key-v1"
)

// RootKey is the instance root key. It is held in memory only and never leaves
// the domain: callers encrypt and decrypt with it. Its blobs are raw AES-GCM
// with no version trailer.
type RootKey struct {
	bytes []byte
}

func GenerateRootKey() (*RootKey, error) {
	b, err := randomBytes(rootKeyLength)
	if err != nil {
		return nil, err
	}
	return &RootKey{bytes: b}, nil
}

func RootKeyFromBytes(b []byte) *RootKey { return &RootKey{bytes: b} }

func (k *RootKey) Encrypt(plainText []byte) ([]byte, error) { return aesGCMEncrypt(plainText, k.bytes) }

func (k *RootKey) Decrypt(cipherText []byte) ([]byte, error) {
	return aesGCMDecrypt(cipherText, k.bytes)
}

// CookieSigningKey derives the cookie signing key, so it is unique per
// deployment and stable across restarts, replicas and KEK rotations.
func (k *RootKey) CookieSigningKey() (string, error) {
	derived, err := hkdf.Key(sha256.New, k.bytes, nil, cookieSigningKeyContext, 32)
	if err != nil {
		return "", err
	}
	return base64.StdEncoding.EncodeToString(derived), nil
}

func (k *RootKey) Equal(other *RootKey) bool {
	return len(k.bytes) == len(other.bytes) && subtle.ConstantTimeCompare(k.bytes, other.bytes) == 1
}

// ExportForWrapping is only for wrapping the root key itself, with the
// instance encryption key or the HSM.
func (k *RootKey) ExportForWrapping() []byte { return k.bytes }
