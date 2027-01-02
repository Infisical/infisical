package kms

import (
	"errors"

	"github.com/infisical/api/internal/platform/crypto/cipher"
)

var errRootKeyNotLoaded = errors.New("KMS: root key not loaded")

// EncryptWithRootKey encrypts with the instance root key: AES-256-GCM with no version suffix,
// the blob format of encryptWithRootKey in the TS backend.
func (s *Service) EncryptWithRootKey(plaintext []byte) ([]byte, error) {
	rootKey := s.getRootKey()
	if len(rootKey) == 0 {
		return nil, errRootKeyNotLoaded
	}
	return cipher.SymmetricEncrypt(plaintext, rootKey)
}

// DecryptWithRootKey decrypts a blob made by EncryptWithRootKey or by the TS backend's encryptWithRootKey.
func (s *Service) DecryptWithRootKey(ciphertext []byte) ([]byte, error) {
	rootKey := s.getRootKey()
	if len(rootKey) == 0 {
		return nil, errRootKeyNotLoaded
	}
	return cipher.SymmetricDecrypt(ciphertext, rootKey)
}
