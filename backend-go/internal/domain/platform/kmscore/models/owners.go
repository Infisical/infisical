package models

import (
	"bytes"
	"encoding/base64"
	"encoding/json"

	"github.com/google/uuid"
)

// EncryptedDataKey is a data key as stored: wrapped by the KMS key it names.
// It is read from one row, so a key switch committing between two reads cannot
// pair one key with the other's ciphertext.
type EncryptedDataKey struct {
	KmsKeyID         uuid.UUID
	EncryptedDataKey []byte
	OrgID            uuid.UUID
}

func (k EncryptedDataKey) Equal(other EncryptedDataKey) bool {
	return k.KmsKeyID == other.KmsKeyID && k.OrgID == other.OrgID && bytes.Equal(k.EncryptedDataKey, other.EncryptedDataKey)
}

// encryptedDataKeyCacheJSON is frozen, field order included: TS pods read and
// write the same Redis entries during a rolling deploy.
type encryptedDataKeyCacheJSON struct {
	KmsSecretManagerKeyID            string `json:"kmsSecretManagerKeyId"`
	KmsSecretManagerEncryptedDataKey string `json:"kmsSecretManagerEncryptedDataKey"`
	OrgID                            string `json:"orgId"`
}

func (k EncryptedDataKey) CacheJSON() ([]byte, error) {
	return json.Marshal(encryptedDataKeyCacheJSON{
		KmsSecretManagerKeyID:            k.KmsKeyID.String(),
		KmsSecretManagerEncryptedDataKey: base64.StdEncoding.EncodeToString(k.EncryptedDataKey),
		OrgID:                            k.OrgID.String(),
	})
}

// EncryptedDataKeyFromCacheJSON returns nil for a partial entry (a TS pod
// caches a project before first use) or one that does not parse: a miss, never a key.
func EncryptedDataKeyFromCacheJSON(raw []byte) *EncryptedDataKey {
	var payload encryptedDataKeyCacheJSON
	if err := json.Unmarshal(raw, &payload); err != nil {
		return nil
	}
	if payload.KmsSecretManagerKeyID == "" || payload.KmsSecretManagerEncryptedDataKey == "" || payload.OrgID == "" {
		return nil
	}
	kmsKeyID, err := uuid.Parse(payload.KmsSecretManagerKeyID)
	if err != nil {
		return nil
	}
	orgID, err := uuid.Parse(payload.OrgID)
	if err != nil {
		return nil
	}
	dataKey, err := base64.StdEncoding.DecodeString(payload.KmsSecretManagerEncryptedDataKey)
	if err != nil {
		return nil
	}
	return &EncryptedDataKey{KmsKeyID: kmsKeyID, EncryptedDataKey: dataKey, OrgID: orgID}
}

// OrganizationKey is the key columns of an organization: the KMS key
// (kmsDefaultKeyId) and the data key it wraps (kmsEncryptedDataKey). Each is
// set once, on first use.
type OrganizationKey struct {
	OrgID            uuid.UUID
	KmsKeyID         *uuid.UUID
	EncryptedDataKey []byte
}

// ProjectKey is the key columns of a project: kmsSecretManagerKeyId,
// kmsSecretManagerEncryptedDataKey and kmsCertificateKeyId.
type ProjectKey struct {
	ProjectID           string
	OrgID               uuid.UUID
	KmsKeyID            *uuid.UUID
	EncryptedDataKey    []byte
	CertificateKmsKeyID *uuid.UUID
}

func assignKmsKey(current **uuid.UUID, kmsKeyID uuid.UUID, owner string) error {
	if *current != nil {
		return ruleViolation("%s already has a KMS key", owner)
	}
	*current = &kmsKeyID
	return nil
}

func assignDataKey(kmsKeyID *uuid.UUID, current *[]byte, encryptedDataKey []byte, owner string) error {
	if kmsKeyID == nil {
		return ruleViolation("%s has no KMS key to encrypt a data key", owner)
	}
	if *current != nil {
		return ruleViolation("%s already has a data key", owner)
	}
	*current = encryptedDataKey
	return nil
}

func (k *OrganizationKey) describe() string { return "Organization '" + k.OrgID.String() + "'" }

func (k *OrganizationKey) HasDataKey() bool { return k.EncryptedDataKey != nil }

func (k *OrganizationKey) AssignKmsKey(kmsKeyID uuid.UUID) error {
	return assignKmsKey(&k.KmsKeyID, kmsKeyID, k.describe())
}

func (k *OrganizationKey) AssignDataKey(encryptedDataKey []byte) error {
	return assignDataKey(k.KmsKeyID, &k.EncryptedDataKey, encryptedDataKey, k.describe())
}

// Material pairs the data key with the KMS key that wraps it.
func (k *OrganizationKey) Material() (EncryptedDataKey, error) {
	if k.KmsKeyID == nil || k.EncryptedDataKey == nil {
		return EncryptedDataKey{}, ruleViolation("Invalid organization KMS")
	}
	return EncryptedDataKey{KmsKeyID: *k.KmsKeyID, EncryptedDataKey: k.EncryptedDataKey, OrgID: k.OrgID}, nil
}

func (k *ProjectKey) describe() string { return "Project '" + k.ProjectID + "'" }

func (k *ProjectKey) HasDataKey() bool { return k.EncryptedDataKey != nil }

func (k *ProjectKey) AssignKmsKey(kmsKeyID uuid.UUID) error {
	return assignKmsKey(&k.KmsKeyID, kmsKeyID, k.describe())
}

func (k *ProjectKey) AssignDataKey(encryptedDataKey []byte) error {
	return assignDataKey(k.KmsKeyID, &k.EncryptedDataKey, encryptedDataKey, k.describe())
}

func (k *ProjectKey) Material() (EncryptedDataKey, error) {
	if k.KmsKeyID == nil || k.EncryptedDataKey == nil {
		return EncryptedDataKey{}, ruleViolation("Invalid project KMS")
	}
	return EncryptedDataKey{KmsKeyID: *k.KmsKeyID, EncryptedDataKey: k.EncryptedDataKey, OrgID: k.OrgID}, nil
}

func (k *ProjectKey) AssignCertificateKey(kmsKeyID uuid.UUID) error {
	if k.CertificateKmsKeyID != nil {
		return ruleViolation("Project '%s' already has a certificate key", k.ProjectID)
	}
	k.CertificateKmsKeyID = &kmsKeyID
	return nil
}

// SwitchTo points the project at another KMS key holding the same data key.
// It returns the previous key ID so the store can refuse to overwrite a
// concurrent switch.
func (k *ProjectKey) SwitchTo(kmsKeyID uuid.UUID, encryptedDataKey []byte) (uuid.UUID, error) {
	if k.KmsKeyID == nil || k.EncryptedDataKey == nil {
		return uuid.Nil, ruleViolation("Project '%s' has no data key to switch", k.ProjectID)
	}
	previous := *k.KmsKeyID
	k.KmsKeyID = &kmsKeyID
	k.EncryptedDataKey = encryptedDataKey
	return previous, nil
}

const backupForeign = "Backup does not belong to project"

// Backup takes this project's data key encrypted under the org's KMS key.
func (k *ProjectKey) Backup(wrapped EncryptedDataKey) (*ProjectKeyBackup, error) {
	if wrapped.OrgID != k.OrgID {
		return nil, ruleViolation(backupForeign)
	}
	return NewProjectKeyBackup(k.ProjectID, wrapped.KmsKeyID.String(), wrapped.EncryptedDataKey), nil
}

// AssertRestorable runs before decrypting, so a backup of another project or
// org is refused before any key is opened.
func (k *ProjectKey) AssertRestorable(backup *ProjectKeyBackup, backupKeyOrgID uuid.UUID) error {
	if backup.ProjectID != k.ProjectID || backupKeyOrgID != k.OrgID {
		return ruleViolation(backupForeign)
	}
	return nil
}

// RestoreFrom takes the backup's data key encrypted under the project's new KMS key.
func (k *ProjectKey) RestoreFrom(backup *ProjectKeyBackup, backupKeyOrgID uuid.UUID, restored EncryptedDataKey) error {
	if err := k.AssertRestorable(backup, backupKeyOrgID); err != nil {
		return err
	}
	if restored.OrgID != k.OrgID {
		return ruleViolation(backupForeign)
	}
	k.KmsKeyID = &restored.KmsKeyID
	k.EncryptedDataKey = restored.EncryptedDataKey
	return nil
}
