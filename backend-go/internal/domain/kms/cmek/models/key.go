// Package models holds what a customer-managed encryption key (CMEK) is: a project KMS key that is
// neither reserved for Infisical's own use nor backed by an external KMS. CMEK owns no tables; the key
// rows, their material and every cryptographic operation belong to KMS Core.
package models

import (
	"fmt"
	"slices"
	"strings"
	"time"

	"github.com/google/uuid"

	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
)

// Key is a customer-managed key as the API shows it. It never carries key material.
type Key struct {
	ID                   uuid.UUID
	Name                 string
	Description          *string
	OrgID                uuid.UUID
	ProjectID            string
	KeyUsage             kmsmodels.KeyUsage
	Algorithm            string
	Version              int
	IsDisabled           bool
	IsExportable         bool
	HasDeleteProtection  bool
	IsPublicKeyPublished bool
	KmipMetadata         []byte
	CreatedAt            time.Time
	UpdatedAt            time.Time
}

// FromKmsKey returns nil when the KMS key is missing, reserved, external or belongs to no project.
func FromKmsKey(key *kmsmodels.KmsKeyDetails) *Key {
	if key == nil || key.IsReserved || key.IsExternal || key.ProjectID == nil {
		return nil
	}
	return &Key{
		ID: key.ID, Name: key.Name, Description: key.Description, OrgID: key.OrgID, ProjectID: *key.ProjectID,
		KeyUsage: key.KeyUsage, Algorithm: key.EncryptionAlgorithm, Version: key.Version,
		IsDisabled: key.IsDisabled, IsExportable: key.IsExportable, HasDeleteProtection: key.HasDeleteProtection,
		IsPublicKeyPublished: key.IsPublicKeyPublished, KmipMetadata: key.KmipMetadata,
		CreatedAt: key.CreatedAt, UpdatedAt: key.UpdatedAt,
	}
}

// ML-DSA has no registered JWK representation yet, so verifiers could not read it.
var jwkAlgorithms = []string{
	kmsmodels.AlgorithmRSA2048, kmsmodels.AlgorithmRSA4096, kmsmodels.AlgorithmECCNISTP256,
	kmsmodels.AlgorithmECCNISTP384, kmsmodels.AlgorithmECCNISTP521, kmsmodels.AlgorithmED25519,
}

// CanPublishPublicKey says whether a key of this usage and algorithm can be served as a JWKS.
func CanPublishPublicKey(usage kmsmodels.KeyUsage, algorithm string) bool {
	return usage == kmsmodels.KeyUsageSignVerify && slices.Contains(jwkAlgorithms, algorithm)
}

func (k *Key) CanPublishPublicKey() bool { return CanPublishPublicKey(k.KeyUsage, k.Algorithm) }

// JWKKeyID is the kid of the key's current version, nil for a key that cannot be published.
func (k *Key) JWKKeyID() *string {
	if !k.CanPublishPublicKey() {
		return nil
	}
	kid := fmt.Sprintf("%s:v%d", k.ID, k.Version)
	return &kid
}

// JWKSURL is where the published public key is served, nil when unpublished or the site URL is unset.
func (k *Key) JWKSURL(siteURL string) *string {
	if !k.IsPublicKeyPublished || siteURL == "" {
		return nil
	}
	url := fmt.Sprintf("%s/api/v1/kms/keys/%s/jwks.json", siteURL, k.ID)
	return &url
}

// IsPQCAlgorithm reports the post-quantum algorithms, which need the kmsPqc plan feature.
func IsPQCAlgorithm(algorithm string) bool {
	return strings.HasPrefix(algorithm, "ML_DSA") || strings.HasPrefix(algorithm, "ML_KEM")
}

// HasPublicKey reports the algorithms whose key material is a key pair.
func HasPublicKey(usage kmsmodels.KeyUsage) bool {
	return usage == kmsmodels.KeyUsageSignVerify || usage == kmsmodels.KeyUsageEncapsulateDecapsulate
}
