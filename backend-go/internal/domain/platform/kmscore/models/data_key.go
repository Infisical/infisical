package models

import (
	"crypto/hkdf"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
)

const (
	dataKeyLength     = 32
	blindIndexContext = "infisical-secret-value-blind-index-v1"
)

// DataKey is the AES-256 key an org or project encrypts its data with. It is
// also the key behind input-key encryption. Its blobs always end in "v01".
type DataKey struct {
	bytes []byte
}

func GenerateDataKey() (*DataKey, error) {
	b, err := randomBytes(dataKeyLength)
	if err != nil {
		return nil, err
	}
	return &DataKey{bytes: b}, nil
}

func DataKeyFromBytes(b []byte) *DataKey { return &DataKey{bytes: b} }

func (k *DataKey) Encrypt(plainText []byte) ([]byte, error) {
	encrypted, err := aesGCMEncrypt(plainText, k.bytes)
	if err != nil {
		return nil, err
	}
	return EncodeCiphertextV01(encrypted), nil
}

func (k *DataKey) Decrypt(cipherTextBlob []byte) ([]byte, error) {
	return aesGCMDecrypt(StripCiphertextV01(cipherTextBlob), k.bytes)
}

// ExportForWrapping is only for a KMS key to wrap: its internal material or an
// external provider encrypts these bytes.
func (k *DataKey) ExportForWrapping() []byte { return k.bytes }

// CipherPair encrypts and decrypts with one data key, which stays inside it.
type CipherPair struct {
	key *DataKey
}

func (k *DataKey) CipherPair() *CipherPair { return &CipherPair{key: k} }

func (c *CipherPair) Encrypt(plainText []byte) ([]byte, error) { return c.key.Encrypt(plainText) }

func (c *CipherPair) Decrypt(cipherTextBlob []byte) ([]byte, error) {
	return c.key.Decrypt(cipherTextBlob)
}

// SecretBlindIndex is HMAC-SHA256 of the value under a key derived from the
// data key, so equal secret values can be found without decrypting them.
func (c *CipherPair) SecretBlindIndex(secretValue []byte) (string, error) {
	indexKey, err := hkdf.Key(sha256.New, c.key.bytes, nil, blindIndexContext, 32)
	if err != nil {
		return "", err
	}
	mac := hmac.New(sha256.New, indexKey)
	mac.Write(secretValue)
	return hex.EncodeToString(mac.Sum(nil)), nil
}
