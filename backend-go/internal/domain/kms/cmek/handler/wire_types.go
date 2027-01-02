package handler

import (
	"encoding/base64"
	"encoding/json"
	"fmt"
	"regexp"
	"slices"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/cmek/models"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// Key is the wire shape of a customer-managed key (CmekSchema). encryptionAlgorithm is the deprecated alias of algorithm.
type Key struct {
	ID                   uuid.UUID       `json:"id"`
	Description          *string         `json:"description"`
	IsDisabled           bool            `json:"isDisabled"`
	OrgID                uuid.UUID       `json:"orgId"`
	Name                 string          `json:"name"`
	CreatedAt            time.Time       `json:"createdAt"`
	UpdatedAt            time.Time       `json:"updatedAt"`
	ProjectID            string          `json:"projectId"`
	KeyUsage             string          `json:"keyUsage"`
	KmipMetadata         json.RawMessage `json:"kmipMetadata"`
	IsExportable         bool            `json:"isExportable"`
	HasDeleteProtection  bool            `json:"hasDeleteProtection"`
	IsPublicKeyPublished bool            `json:"isPublicKeyPublished"`
	Version              int             `json:"version"`
	EncryptionAlgorithm  string          `json:"encryptionAlgorithm"`
	Algorithm            string          `json:"algorithm"`
	Kid                  *string         `json:"kid" doc:"The key's identifier in the set: the KMS key ID followed by the key version, such as <key-id>:v1. Put it in the kid header of tokens signed with this key, so verifiers can find the key."`
	JwksURL              *string         `json:"jwksUrl"`
}

func (h *Handler) toKey(key *models.Key) Key {
	metadata := json.RawMessage("null")
	if len(key.KmipMetadata) > 0 {
		metadata = key.KmipMetadata
	}
	return Key{
		ID: key.ID, Description: key.Description, IsDisabled: key.IsDisabled, OrgID: key.OrgID, Name: key.Name,
		CreatedAt: key.CreatedAt, UpdatedAt: key.UpdatedAt, ProjectID: key.ProjectID, KeyUsage: string(key.KeyUsage),
		KmipMetadata: metadata, IsExportable: key.IsExportable, HasDeleteProtection: key.HasDeleteProtection,
		IsPublicKeyPublished: key.IsPublicKeyPublished, Version: key.Version,
		EncryptionAlgorithm: key.Algorithm, Algorithm: key.Algorithm,
		Kid: key.JWKKeyID(), JwksURL: key.JWKSURL(h.siteURL),
	}
}

type keyRes struct {
	Key Key `json:"key"`
}

var slugPattern = regexp.MustCompile(`^[a-z0-9]+(-[a-z0-9]+)*$`)

// slug applies slugSchema({ min: 1, max, field }) and returns the trimmed value.
func slug(value, field string, maxLength int, path ...any) (string, error) {
	value = strings.TrimSpace(value)
	switch {
	case value == "":
		return "", errutil.Invalid(field+" field must be at least 1 lowercase character", path...)
	case utf8.RuneCountInString(value) > maxLength:
		return "", errutil.Invalid(fmt.Sprintf("%s field must be at most %d lowercase characters", field, maxLength), path...)
	case !slugPattern.MatchString(value):
		return "", errutil.Invalid(field+" field can only contain lowercase letters, numbers, and hyphens", path...)
	}
	return value, nil
}

const (
	keyNameMaxLength     = 32
	descriptionMaxLength = 255
)

func keyName(name string, path ...any) (string, error) {
	return slug(name, "Name", keyNameMaxLength, path...)
}

func keyDescription(description *string) (*string, error) {
	if description == nil {
		return nil, nil //nolint:nilnil // an absent description stays absent
	}
	trimmed := strings.TrimSpace(*description)
	if utf8.RuneCountInString(trimmed) > descriptionMaxLength {
		return nil, errutil.Invalid("String must contain at most 255 character(s)", "description")
	}
	return &trimmed, nil
}

// decodeBase64 applies createBase64Schema(field, maxBytes): padded standard base64, bounded once decoded.
func decodeBase64(value, field string, maxBytes int, path ...any) ([]byte, error) {
	decoded, err := base64.StdEncoding.Strict().DecodeString(value)
	if err != nil || strings.ContainsAny(value, "\r\n") {
		return nil, errutil.Invalid(field+" must be base64 encoded", path...)
	}
	if len(decoded) > maxBytes {
		return nil, errutil.Invalid(fmt.Sprintf("%s cannot exceed %d bytes", field, maxBytes), path...)
	}
	return decoded, nil
}

func encode(raw []byte) string { return base64.StdEncoding.EncodeToString(raw) }

// keyAlgorithm resolves `algorithm` and its deprecated alias `encryptionAlgorithm`; empty when neither is set.
func keyAlgorithm(algorithm, alias *string) (string, error) {
	for field, value := range map[string]*string{"algorithm": algorithm, "encryptionAlgorithm": alias} {
		if value != nil && !models.IsKeyAlgorithm(*value) {
			return "", errutil.Invalid(fmt.Sprintf("Invalid enum value. Received '%s'", *value), field)
		}
	}
	if algorithm != nil {
		return *algorithm, nil
	}
	if alias != nil {
		return *alias, nil
	}
	return "", nil
}

func keyUsage(usage string, path ...any) (kmsmodels.KeyUsage, error) {
	if !slices.Contains(models.KeyUsages, kmsmodels.KeyUsage(usage)) {
		return "", errutil.Invalid(fmt.Sprintf("Invalid enum value. Received '%s'", usage), path...)
	}
	return kmsmodels.KeyUsage(usage), nil
}

var createAlgorithmKinds = map[kmsmodels.KeyUsage]string{
	kmsmodels.KeyUsageEncryptDecrypt:         "symmetric encryption algorithm",
	kmsmodels.KeyUsageSignVerify:             "asymmetric sign-verify algorithm",
	kmsmodels.KeyUsageGenerateVerifyMac:      "HMAC algorithm",
	kmsmodels.KeyUsageEncapsulateDecapsulate: "KEM algorithm",
}

var importAlgorithmKinds = map[kmsmodels.KeyUsage]string{
	kmsmodels.KeyUsageEncryptDecrypt:         "a symmetric algorithm for encrypt-decrypt keys",
	kmsmodels.KeyUsageSignVerify:             "an asymmetric algorithm for sign-verify keys",
	kmsmodels.KeyUsageGenerateVerifyMac:      "an HMAC algorithm for generate-verify-mac keys",
	kmsmodels.KeyUsageEncapsulateDecapsulate: "a KEM algorithm for encapsulate-decapsulate keys",
}

func signingAlgorithm(value string) (kmsmodels.SigningAlgorithm, error) {
	algorithm := kmsmodels.SigningAlgorithm(value)
	for _, keyAlgorithm := range models.AlgorithmsFor(kmsmodels.KeyUsageSignVerify) {
		if slices.Contains(kmsmodels.SigningAlgorithmsFor(keyAlgorithm), algorithm) {
			return algorithm, nil
		}
	}
	return "", errutil.Invalid(fmt.Sprintf("Invalid enum value. Received '%s'", value), "signingAlgorithm")
}
