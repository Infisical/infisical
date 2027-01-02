package models

import (
	"crypto/sha256"
	"encoding/base64"
	"encoding/hex"
	"strings"
)

// ProjectKeyBackup is a project's data key wrapped by an org key, in the frozen format
// v1.<projectId>.secretManager.<kmsKeyId>.<base64 encrypted data key>.<sha256 hex of the rest>.
type ProjectKeyBackup struct {
	ProjectID string
	// KmsKeyID is the org key that encrypted the data key, as written in the backup.
	KmsKeyID         string
	EncryptedDataKey []byte
	value            string
}

func backupHash(body string) string {
	sum := sha256.Sum256([]byte(body))
	return hex.EncodeToString(sum[:])
}

func NewProjectKeyBackup(projectID, kmsKeyID string, encryptedDataKey []byte) *ProjectKeyBackup {
	body := "v1." + projectID + ".secretManager." + kmsKeyID + "." + base64.StdEncoding.EncodeToString(encryptedDataKey)
	return &ProjectKeyBackup{ProjectID: projectID, KmsKeyID: kmsKeyID, EncryptedDataKey: encryptedDataKey, value: body + "." + backupHash(body)}
}

func ParseProjectKeyBackup(backup, expectedProjectID string) (*ProjectKeyBackup, error) {
	parts := strings.Split(backup, ".")
	lastDot := strings.LastIndex(backup, ".")
	if len(parts) < 6 || lastDot < 0 || backupHash(backup[:lastDot]) != parts[5] {
		return nil, ruleViolation("Invalid backup")
	}
	if parts[1] != expectedProjectID {
		return nil, ruleViolation("Backup does not belong to project")
	}
	// Node's base64 decoder never fails; a value that does not decode cannot open either.
	encryptedDataKey, err := base64.StdEncoding.DecodeString(parts[4])
	if err != nil {
		return nil, ruleViolation("Invalid backup")
	}
	return &ProjectKeyBackup{ProjectID: parts[1], KmsKeyID: parts[3], EncryptedDataKey: encryptedDataKey, value: backup}, nil
}

func (b *ProjectKeyBackup) String() string { return b.value }
