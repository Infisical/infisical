// Package handler serves the external KMS API under /api/v1/external-kms: the
// generic routes, which name the provider in the body, and one set of routes
// per provider under /aws, /gcp and /azure.
package handler

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/domain/platform/kmscore/service"
	"github.com/infisical/api/internal/platform/errutil"
)

// kmsKey is the kms_keys row as the API returns it.
type kmsKey struct {
	ID                   uuid.UUID       `json:"id"`
	Description          *string         `json:"description"`
	IsDisabled           bool            `json:"isDisabled"`
	IsReserved           bool            `json:"isReserved"`
	OrgID                uuid.UUID       `json:"orgId"`
	Name                 string          `json:"name"`
	CreatedAt            time.Time       `json:"createdAt"`
	UpdatedAt            time.Time       `json:"updatedAt"`
	ProjectID            *string         `json:"projectId"`
	KeyUsage             string          `json:"keyUsage"`
	KmipMetadata         json.RawMessage `json:"kmipMetadata"`
	IsExportable         bool            `json:"isExportable"`
	HasDeleteProtection  bool            `json:"hasDeleteProtection"`
	IsPublicKeyPublished bool            `json:"isPublicKeyPublished"`
}

func toKmsKey(k *models.KmsKey) kmsKey {
	metadata := json.RawMessage("null")
	if len(k.KmipMetadata) > 0 {
		metadata = k.KmipMetadata
	}
	return kmsKey{
		ID: k.ID, Description: k.Description, IsDisabled: k.IsDisabled, IsReserved: k.IsReserved, OrgID: k.OrgID,
		Name: k.Name, CreatedAt: k.CreatedAt, UpdatedAt: k.UpdatedAt, ProjectID: k.ProjectID, KeyUsage: string(k.KeyUsage),
		KmipMetadata: metadata, IsExportable: k.IsExportable, HasDeleteProtection: k.HasDeleteProtection,
		IsPublicKeyPublished: k.IsPublicKeyPublished,
	}
}

// externalConfig is the external_kms row without its encrypted inputs.
type externalConfig struct {
	ID            uuid.UUID `json:"id"`
	Status        *string   `json:"status"`
	StatusDetails *string   `json:"statusDetails"`
	Provider      string    `json:"provider"`
}

func toExternalConfig(c *models.ExternalKeyConfig) externalConfig {
	return externalConfig{ID: c.ID, Status: c.Status, StatusDetails: c.StatusDetails, Provider: c.Provider}
}

// sanitizedConfiguration is the provider inputs without secrets. Only the
// fields of one provider are set.
type sanitizedConfiguration struct {
	Credential   *sanitizedCredential `json:"credential,omitempty"`
	AwsRegion    string               `json:"awsRegion,omitempty"`
	KmsKeyID     *string              `json:"kmsKeyId,omitempty"`
	GcpRegion    string               `json:"gcpRegion,omitempty"`
	KeyName      string               `json:"keyName,omitempty"`
	VaultBaseURL string               `json:"vaultBaseUrl,omitempty"`
}

type sanitizedCredential struct {
	Type string                  `json:"type"`
	Data sanitizedCredentialData `json:"data"`
}

type sanitizedCredentialData struct {
	AccessKey     string  `json:"accessKey,omitempty"`
	AssumeRoleArn string  `json:"assumeRoleArn,omitempty"`
	ExternalID    *string `json:"externalId,omitempty"`
	TenantID      string  `json:"tenantId,omitempty"`
	ClientID      string  `json:"clientId,omitempty"`
}

func sanitize(inputs *models.ProviderInputs) sanitizedConfiguration {
	switch inputs.Type {
	case models.ProviderAws:
		aws := inputs.Aws.Sanitized()
		return sanitizedConfiguration{
			Credential: &sanitizedCredential{Type: aws.CredentialType, Data: sanitizedCredentialData{
				AccessKey: aws.Credential.AccessKey, AssumeRoleArn: aws.Credential.AssumeRoleArn, ExternalID: aws.Credential.ExternalID,
			}},
			AwsRegion: aws.AwsRegion, KmsKeyID: aws.KmsKeyID,
		}
	case models.ProviderGcp:
		return sanitizedConfiguration{GcpRegion: inputs.Gcp.GcpRegion, KeyName: inputs.Gcp.KeyName}
	case models.ProviderAzure:
		azure := inputs.Azure
		return sanitizedConfiguration{
			Credential: &sanitizedCredential{Type: azure.Credential.Type, Data: sanitizedCredentialData{
				TenantID: azure.Credential.Data.TenantID, ClientID: azure.Credential.Data.ClientID,
			}},
			VaultBaseURL: azure.VaultBaseURL, KeyName: azure.KeyName,
		}
	}
	return sanitizedConfiguration{}
}

// credentialsHash lets a client tell that credentials changed without seeing
// them: SHA-256 of the credential as JSON with sorted keys.
func credentialsHash(inputs *models.ProviderInputs) (string, error) {
	var credential any
	switch inputs.Type {
	case models.ProviderAws:
		credential = inputs.Aws.Credential
	case models.ProviderGcp:
		credential = inputs.Gcp.Credential
	case models.ProviderAzure:
		credential = inputs.Azure.Credential
	}
	raw, err := json.Marshal(credential)
	if err != nil {
		return "", err
	}
	// Through a map: encoding/json writes map keys sorted.
	var generic any
	if err := json.Unmarshal(raw, &generic); err != nil {
		return "", err
	}
	var sorted bytes.Buffer
	encoder := json.NewEncoder(&sorted)
	encoder.SetEscapeHTML(false)
	if err := encoder.Encode(generic); err != nil {
		return "", err
	}
	sum := sha256.Sum256(bytes.TrimRight(sorted.Bytes(), "\n"))
	return hex.EncodeToString(sum[:]), nil
}

// parseProvider reads {type, inputs} of a create request and validates the inputs.
func parseProvider(raw json.RawMessage) (*models.ProviderInputs, error) {
	var envelope struct {
		Type   string          `json:"type"`
		Inputs json.RawMessage `json:"inputs"`
	}
	if err := json.Unmarshal(raw, &envelope); err != nil || len(envelope.Inputs) == 0 {
		return nil, errutil.Invalid("Required", "provider")
	}
	return parseInputs(envelope.Type, envelope.Inputs, "provider", "inputs")
}

func parseInputs(providerType string, raw json.RawMessage, path ...any) (*models.ProviderInputs, error) {
	inputs := &models.ProviderInputs{Type: providerType}
	var target any
	switch providerType {
	case models.ProviderAws:
		inputs.Aws = &models.AwsInputs{}
		target = inputs.Aws
	case models.ProviderGcp:
		inputs.Gcp = &models.GcpInputs{}
		target = inputs.Gcp
	case models.ProviderAzure:
		inputs.Azure = &models.AzureInputs{}
		target = inputs.Azure
	default:
		return nil, errutil.Invalid("Invalid discriminator value. Expected 'aws' | 'gcp' | 'azure'", "provider", "type")
	}
	if err := json.Unmarshal(raw, target); err != nil {
		return nil, errutil.Invalid("Invalid input", path...)
	}
	if err := inputs.Validate(path...); err != nil {
		return nil, err
	}
	return inputs, nil
}

// parseChanges reads the partial inputs of an update: a JSON object, or nothing.
func parseChanges(providerType string, raw json.RawMessage, path ...any) (*service.ProviderChanges, error) {
	changes := &service.ProviderChanges{Type: providerType}
	if len(raw) == 0 || string(raw) == "null" {
		return changes, nil
	}
	if err := json.Unmarshal(raw, &changes.Inputs); err != nil {
		return nil, errutil.Invalid("Expected object", path...)
	}
	return changes, nil
}

// kmsName applies the name rules of the API: 1 to 32 characters, trimmed and lowercased.
func kmsName(name string) (string, error) {
	if name == "" {
		return "", errutil.Invalid("String must contain at least 1 character(s)", "name")
	}
	name = strings.ToLower(strings.TrimSpace(name))
	if len(name) > 32 {
		return "", errutil.Invalid("String must contain at most 32 character(s)", "name")
	}
	return name, nil
}

func kmsDescription(description *string) (*string, error) {
	if description == nil {
		return nil, nil //nolint:nilnil // an absent description stays absent
	}
	trimmed := strings.TrimSpace(*description)
	if len(trimmed) > 255 {
		return nil, errutil.Invalid("String must contain at most 255 character(s)", "description")
	}
	return &trimmed, nil
}
