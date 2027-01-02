package models

import (
	"encoding/json"

	"github.com/google/uuid"
)

// LegacyEncryptionKeyID is the fixed ID of the single kms_legacy_encryption_keys row.
var LegacyEncryptionKeyID = uuid.MustParse("00000000-0000-0000-0000-000000000001")

// LegacyKeySnapshot is the env keys the pre-KMS encryption tier reads. The
// JSON names are frozen: TS pods read the same row.
type LegacyKeySnapshot struct {
	EncryptionKey     string `json:"ENCRYPTION_KEY,omitempty"`
	RootEncryptionKey string `json:"ROOT_ENCRYPTION_KEY,omitempty"`
}

func (s *LegacyKeySnapshot) hasKey() bool {
	return s != nil && (s.EncryptionKey != "" || s.RootEncryptionKey != "")
}

type LegacyKeyMaterial struct {
	// Current is what the legacy tier resolves after the FIPS relabel. Writes always use it.
	Current LegacyKeySnapshot `json:"current"`
	// Original is the env before the relabel: a decrypt-only fallback.
	Original *LegacyKeySnapshot `json:"original,omitempty"`
}

// LegacyKeyMaterialFromEnv returns nil when the env holds no key at all.
func LegacyKeyMaterialFromEnv(current LegacyKeySnapshot, original *LegacyKeySnapshot) *LegacyKeyMaterial {
	if !current.hasKey() && !original.hasKey() {
		return nil
	}
	return &LegacyKeyMaterial{Current: current, Original: original}
}

// LegacyEncryptionKey is the env keys captured at first boot and encrypted by
// the root key, so rotating the env key does not strand legacy-encrypted rows.
type LegacyEncryptionKey struct {
	ID                   uuid.UUID
	EncryptedKeySnapshot []byte
}

func NewLegacyEncryptionKey(material *LegacyKeyMaterial, rootKey *RootKey) (*LegacyEncryptionKey, error) {
	plain, err := json.Marshal(material)
	if err != nil {
		return nil, err
	}
	encrypted, err := rootKey.Encrypt(plain)
	if err != nil {
		return nil, err
	}
	return &LegacyEncryptionKey{ID: LegacyEncryptionKeyID, EncryptedKeySnapshot: encrypted}, nil
}

func (k *LegacyEncryptionKey) Open(rootKey *RootKey) (*LegacyKeyMaterial, error) {
	plain, err := rootKey.Decrypt(k.EncryptedKeySnapshot)
	if err != nil {
		return nil, err
	}
	var material LegacyKeyMaterial
	if err := json.Unmarshal(plain, &material); err != nil {
		return nil, err
	}
	return &material, nil
}
