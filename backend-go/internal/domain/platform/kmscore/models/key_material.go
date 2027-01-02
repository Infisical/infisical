package models

import (
	"crypto/hmac"
	"crypto/sha1" //nolint:gosec // HMAC-SHA-1 is an algorithm customers can pick for MAC keys
	"crypto/sha256"
	"crypto/sha512"
	"hash"
)

const (
	minHMACImportKeyLength = 16
	maxHMACImportKeyLength = 1024
)

// KeyMaterial is plaintext key material with the usage and algorithm it was
// made for. It only lives between unwrapping and use, so nothing holds it for
// the life of a request.
type KeyMaterial struct {
	bytes     []byte
	Usage     KeyUsage
	Algorithm string
}

func symmetricKeyLength(algorithm string) int {
	if algorithm == AlgorithmAES128GCM {
		return 16
	}
	return 32
}

type hmacConfig struct {
	newHash   func() hash.Hash
	keyLength int
}

var hmacConfigs = map[string]hmacConfig{
	AlgorithmHMACSHA1:   {sha1.New, 20},
	AlgorithmHMACSHA224: {sha256.New224, 28},
	AlgorithmHMACSHA256: {sha256.New, 32},
	AlgorithmHMACSHA384: {sha512.New384, 48},
	AlgorithmHMACSHA512: {sha512.New, 64},
}

// GenerateSymmetricKeyMaterial makes an AES key; an empty algorithm means AES-256-GCM.
func GenerateSymmetricKeyMaterial(algorithm string) (*KeyMaterial, error) {
	if algorithm == "" {
		algorithm = AlgorithmAES256GCM
	}
	b, err := randomBytes(symmetricKeyLength(algorithm))
	if err != nil {
		return nil, err
	}
	return &KeyMaterial{bytes: b, Usage: KeyUsageEncryptDecrypt, Algorithm: algorithm}, nil
}

// GenerateKeyMaterial makes new material. Empty usage and algorithm mean an
// AES-256-GCM encrypt-decrypt key.
func GenerateKeyMaterial(usage KeyUsage, algorithm string) (*KeyMaterial, error) {
	if usage == "" {
		usage = KeyUsageEncryptDecrypt
	}
	if algorithm == "" {
		algorithm = AlgorithmAES256GCM
	}
	if err := AssertAlgorithmFits(usage, algorithm); err != nil {
		return nil, err
	}
	switch usage {
	case KeyUsageEncryptDecrypt:
		return GenerateSymmetricKeyMaterial(algorithm)
	case KeyUsageSignVerify:
		privateKeyPEM, err := generateSigningKey(algorithm)
		if err != nil {
			return nil, err
		}
		return &KeyMaterial{bytes: privateKeyPEM, Usage: usage, Algorithm: algorithm}, nil
	case KeyUsageGenerateVerifyMac:
		b, err := randomBytes(hmacConfigs[algorithm].keyLength)
		if err != nil {
			return nil, err
		}
		return &KeyMaterial{bytes: b, Usage: usage, Algorithm: algorithm}, nil
	case KeyUsageEncapsulateDecapsulate:
		privateKey, err := generateKemPrivateKey(algorithm)
		if err != nil {
			return nil, err
		}
		return &KeyMaterial{bytes: privateKey, Usage: usage, Algorithm: algorithm}, nil
	}
	return nil, ruleViolation("Invalid KMS key type. No key material was created for key usage '%s' using algorithm '%s'", usage, algorithm)
}

// ImportKeyMaterial validates material a caller supplied against the declared usage and algorithm.
func ImportKeyMaterial(b []byte, usage KeyUsage, algorithm string) (*KeyMaterial, error) {
	if err := AssertAlgorithmFits(usage, algorithm); err != nil {
		return nil, err
	}
	switch usage {
	case KeyUsageEncryptDecrypt:
		if expected := symmetricKeyLength(algorithm); len(b) != expected {
			return nil, ruleViolation("Invalid key material length for %s. Expected %d bytes, got %d.", algorithm, expected, len(b))
		}
	case KeyUsageSignVerify:
		if isPQCSignAlgorithm(algorithm) {
			return nil, notImplemented("Importing ML-DSA keys")
		}
		if err := assertImportedSigningKey(b, algorithm); err != nil {
			return nil, err
		}
	case KeyUsageGenerateVerifyMac:
		if len(b) < minHMACImportKeyLength || len(b) > maxHMACImportKeyLength {
			return nil, ruleViolation("Invalid HMAC key material length. Expected between %d and %d bytes, got %d.",
				minHMACImportKeyLength, maxHMACImportKeyLength, len(b))
		}
	case KeyUsageEncapsulateDecapsulate:
		if _, err := openKemPrivateKey(b, algorithm); err != nil {
			return nil, err
		}
	}
	return &KeyMaterial{bytes: b, Usage: usage, Algorithm: algorithm}, nil
}

// RestoreKeyMaterial wraps bytes read from storage, which were validated when stored.
func RestoreKeyMaterial(b []byte, usage KeyUsage, algorithm string) *KeyMaterial {
	return &KeyMaterial{bytes: b, Usage: usage, Algorithm: algorithm}
}

func (m *KeyMaterial) Wrap(rootKey *RootKey) ([]byte, error) { return rootKey.Encrypt(m.bytes) }

func (m *KeyMaterial) ExportBytes() []byte { return m.bytes }

func (m *KeyMaterial) assertUsage(allowed ...KeyUsage) error {
	return AssertAlgorithmFits(m.Usage, m.Algorithm, allowed...)
}

func (m *KeyMaterial) Encrypt(plainText []byte) ([]byte, error) {
	if err := m.assertUsage(KeyUsageEncryptDecrypt); err != nil {
		return nil, err
	}
	return aesGCMEncrypt(plainText, m.bytes)
}

func (m *KeyMaterial) Decrypt(cipherText []byte) ([]byte, error) {
	if err := m.assertUsage(KeyUsageEncryptDecrypt); err != nil {
		return nil, err
	}
	return aesGCMDecrypt(cipherText, m.bytes)
}

// PublicKey returns the SPKI DER public key of a sign-verify or encapsulate-decapsulate key.
func (m *KeyMaterial) PublicKey() ([]byte, error) {
	if err := m.assertUsage(KeyUsageSignVerify, KeyUsageEncapsulateDecapsulate); err != nil {
		return nil, err
	}
	if m.Usage == KeyUsageEncapsulateDecapsulate {
		key, err := openKemPrivateKey(m.bytes, m.Algorithm)
		if err != nil {
			return nil, err
		}
		return kemPublicKeySPKI(m.Algorithm, key.publicKeyBytes())
	}
	return publicKeyFromPrivateKey(m.bytes, m.Algorithm)
}

func (m *KeyMaterial) Sign(data []byte, signingAlgorithm SigningAlgorithm, isDigest bool) ([]byte, error) {
	if err := m.assertUsage(KeyUsageSignVerify); err != nil {
		return nil, err
	}
	return signWithKey(m.Algorithm, m.bytes, data, signingAlgorithm, isDigest)
}

func (m *KeyMaterial) Verify(data, signature []byte, signingAlgorithm SigningAlgorithm, isDigest bool) (bool, error) {
	if err := m.assertUsage(KeyUsageSignVerify); err != nil {
		return false, err
	}
	return verifyWithKey(m.Algorithm, m.bytes, data, signature, signingAlgorithm, isDigest)
}

func (m *KeyMaterial) GenerateMac(data []byte) ([]byte, error) {
	if err := m.assertUsage(KeyUsageGenerateVerifyMac); err != nil {
		return nil, err
	}
	mac := hmac.New(hmacConfigs[m.Algorithm].newHash, m.bytes)
	mac.Write(data)
	return mac.Sum(nil), nil
}

func (m *KeyMaterial) VerifyMac(data, mac []byte) (bool, error) {
	expected, err := m.GenerateMac(data)
	if err != nil {
		return false, err
	}
	return hmac.Equal(expected, mac), nil
}
