// Package blindindex computes the searchable, non-reversible indexes stored
// next to encrypted secrets: the KMS-keyed value index and the legacy
// Argon2id secret-name index.
package blindindex

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"errors"

	"github.com/infisical/api/internal/platform/crypto/b64"
	"github.com/infisical/api/internal/platform/crypto/kdf"
	"github.com/infisical/api/internal/platform/crypto/rootkey"
	"github.com/infisical/api/internal/platform/crypto/symmetric"
)

const (
	valueIndexContext = "infisical-secret-value-blind-index-v1"
	valueIndexKeySize = 32
)

// DeriveSecretValueKey derives the HMAC key for secret value blind indexes
// from a project's KMS data key.
func DeriveSecretValueKey(kmsDataKey []byte) ([]byte, error) {
	return kdf.HKDFSHA256(kmsDataKey, valueIndexContext, valueIndexKeySize)
}

// SecretValue is the lowercase hex HMAC-SHA256 of a plaintext secret value.
func SecretValue(plainTextValue string, blindIndexKey []byte) string {
	mac := hmac.New(sha256.New, blindIndexKey)
	mac.Write([]byte(plainTextValue))
	return hex.EncodeToString(mac.Sum(nil))
}

// SecretValueIndexer indexes many values under one data key, deriving the
// HMAC key on first use.
type SecretValueIndexer struct {
	kmsDataKey []byte
	indexKey   []byte
}

func NewSecretValueIndexer(kmsDataKey []byte) *SecretValueIndexer {
	return &SecretValueIndexer{kmsDataKey: kmsDataKey}
}

// Index is not safe for concurrent use; an indexer belongs to one request.
func (i *SecretValueIndexer) Index(plainTextValue string) (string, error) {
	if i.indexKey == nil {
		key, err := DeriveSecretValueKey(i.kmsDataKey)
		if err != nil {
			return "", err
		}
		i.indexKey = key
	}
	return SecretValue(plainTextValue, i.indexKey), nil
}

// LegacySecretNameInput is a secret_blind_indexes row plus the key sets that
// may decrypt its salt. Candidates come from the legacy key snapshot when one
// is loaded, otherwise from the environment keys.
type LegacySecretNameInput struct {
	SecretName  string
	KeyEncoding string
	Salt        symmetric.Encrypted
	Candidates  []rootkey.Keys
}

// LegacySecretName is the base64 Argon2id hash of a secret name under the
// project's encrypted salt, the index of pre-V2 secrets.
func LegacySecretName(in LegacySecretNameInput) (string, error) { //nolint:gocritic // plain input struct, copied once per call
	hasKey := false
	for _, candidate := range in.Candidates {
		hasKey = hasKey || candidate.RootEncryptionKey != "" || candidate.EncryptionKey != ""
	}
	if !hasKey {
		return "", errors.New("Missing secret blind index key") //nolint:staticcheck // message matches the TS backend
	}

	var (
		salt      string
		decrypted bool
		lastErr   error
	)
	for _, candidate := range in.Candidates {
		plaintext, err := decryptSalt(in, candidate)
		if err != nil {
			lastErr = err
			continue
		}
		if plaintext != "" {
			salt, decrypted = plaintext, true
			break
		}
	}
	if !decrypted {
		if lastErr != nil {
			return "", errors.New("No configured encryption key decrypts this secret blind index") //nolint:staticcheck // message matches the TS backend
		}
		return "", errors.New("Missing secret blind index key") //nolint:staticcheck // message matches the TS backend
	}

	hash := kdf.Argon2id32([]byte(in.SecretName), b64.DecodeLenient(salt))
	return b64.Encode(hash), nil
}

// decryptSalt returns "" with no error when the candidate has no key matching
// the row's encoding, so the next candidate is tried.
func decryptSalt(in LegacySecretNameInput, keys rootkey.Keys) (string, error) { //nolint:gocritic // plain input struct, copied once per call
	if keys.RootEncryptionKey != "" && in.KeyEncoding == rootkey.EncodingBase64 {
		return symmetric.DecryptWithBase64Key(in.Salt, keys.RootEncryptionKey)
	}
	if keys.EncryptionKey != "" && in.KeyEncoding == rootkey.EncodingUTF8 {
		return symmetric.DecryptWithRawKey(in.Salt, []byte(keys.EncryptionKey))
	}
	return "", nil
}
