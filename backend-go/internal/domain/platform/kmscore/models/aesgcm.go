package models

import (
	"crypto/aes"
	"crypto/cipher"
	"crypto/rand"
	"errors"
)

const (
	gcmIVLength  = 12
	gcmTagLength = 16
)

// aesGCMEncrypt returns iv(12) || ciphertext || tag(16). The key length picks AES-128 or AES-256.
func aesGCMEncrypt(plainText, key []byte) ([]byte, error) {
	gcm, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	iv := make([]byte, gcmIVLength, gcmIVLength+len(plainText)+gcmTagLength)
	if _, err := rand.Read(iv); err != nil {
		return nil, err
	}
	return gcm.Seal(iv, iv, plainText, nil), nil
}

func aesGCMDecrypt(blob, key []byte) ([]byte, error) {
	if len(blob) < gcmIVLength+gcmTagLength {
		return nil, errors.New("ciphertext is shorter than an AES-GCM IV and tag")
	}
	gcm, err := newGCM(key)
	if err != nil {
		return nil, err
	}
	return gcm.Open(nil, blob[:gcmIVLength], blob[gcmIVLength:], nil)
}

func newGCM(key []byte) (cipher.AEAD, error) {
	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}
	return cipher.NewGCM(block)
}

func randomBytes(n int) ([]byte, error) {
	b := make([]byte, n)
	if _, err := rand.Read(b); err != nil {
		return nil, err
	}
	return b, nil
}
