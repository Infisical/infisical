package service

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"log/slog"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/domain/platform/kmscore/store"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type ExternalKmsDeps struct {
	Tx pgtx.Runner[Stores]
	// Stores read outside a transaction.
	Stores    Stores
	Providers Providers
	DataKeys  *DataKeys
}

// ExternalKms manages the external KMS configurations of an organization: a
// KMS key whose material stays at AWS, GCP or Azure. Every configuration is
// validated against the provider before it is saved. It performs no
// permission or plan checks; the caller authorizes.
type ExternalKms struct {
	logger *slog.Logger
	deps   ExternalKmsDeps
}

func NewExternalKms(logger *slog.Logger, deps *ExternalKmsDeps) *ExternalKms {
	return &ExternalKms{logger: logger, deps: *deps}
}

// ExternalKmsDetails is an external KMS with its decrypted provider inputs.
// The inputs hold credentials: handlers sanitize them before responding.
type ExternalKmsDetails struct {
	Key                 *models.KmsKey
	Inputs              *models.ProviderInputs
	HasLegacyExternalID bool
}

// CountCap is the plan's limit on external KMS configurations, counted over the root org and its sub-orgs.
type CountCap struct {
	RootOrgID    uuid.UUID
	AssertWithin func(used int) error
}

type CreateExternalKmsInput struct {
	OrgID       uuid.UUID
	Name        string
	Description *string
	Provider    models.ProviderInputs
	// CountCap is nil when the plan sets no limit.
	CountCap *CountCap
}

// ProviderChanges is a partial update of provider inputs: Inputs is a JSON
// object whose keys replace the stored ones. Nil Inputs changes nothing.
type ProviderChanges struct {
	Type   string
	Inputs map[string]json.RawMessage
}

type UpdateExternalKmsInput struct {
	Name        *string
	Description *string
	Provider    *ProviderChanges
}

func externalKmsNotFound(id uuid.UUID) error {
	return errutil.NotFound("External KMS with ID '%s' not found", id)
}

func (s *ExternalKms) Create(ctx context.Context, input CreateExternalKmsInput) (*ExternalKmsDetails, error) {
	if input.CountCap != nil {
		used, err := s.deps.Stores.Keys.CountExternalInOrgTree(ctx, input.CountCap.RootOrgID)
		if err != nil {
			return nil, err
		}
		if err := input.CountCap.AssertWithin(used); err != nil {
			return nil, err
		}
	}
	inputs, err := s.validateNew(ctx, input.Provider, input.OrgID)
	if err != nil {
		return nil, err
	}
	orgCipher, err := s.deps.DataKeys.OrganizationCipher(ctx, input.OrgID)
	if err != nil {
		return nil, err
	}
	encrypted, err := sealProviderInputs(orgCipher, inputs)
	if err != nil {
		return nil, err
	}
	key, err := models.NewExternalKey(models.NewExternalKeyInput{
		OrgID: input.OrgID, Name: input.Name, Description: input.Description, Provider: input.Provider.Type,
		EncryptedProviderInputs: encrypted, ProviderInputsVersion: models.ProviderInputsVersionOrgBoundExternalID,
	})
	if err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		return st.Keys.Insert(ctx, key)
	})
	if err != nil {
		return nil, err
	}
	return details(key, inputs), nil
}

// replacement is a validated new set of provider inputs waiting to be saved.
type replacement struct {
	inputs  *models.ProviderInputs
	version int
	// aws is set for AWS, to re-check the external ID inside the transaction.
	aws *models.AwsProviderInputs
	// provenProjectKeys are the wrapped project keys a new Azure vault was shown to open.
	provenProjectKeys [][]byte
}

func (s *ExternalKms) Update(ctx context.Context, id uuid.UUID, input UpdateExternalKmsInput) (*ExternalKmsDetails, error) {
	key, orgCipher, err := s.requireExternal(ctx, id)
	if err != nil {
		return nil, err
	}
	inputs, err := openProviderInputs(key.ExternalRef(), orgCipher)
	if err != nil {
		return nil, err
	}
	var change *replacement
	var encrypted []byte
	if input.Provider != nil {
		if change, err = s.validateUpdate(ctx, *input.Provider, key, inputs); err != nil {
			return nil, err
		}
		inputs = change.inputs
		if encrypted, err = sealProviderInputs(orgCipher, inputs); err != nil {
			return nil, err
		}
	}

	var updated *models.KmsKey
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		current, err := st.Keys.FindForUpdate(ctx, key.ID)
		if err != nil {
			return err
		}
		if current == nil || !current.IsExternal() {
			return externalKmsNotFound(key.ID)
		}
		named := input.Name != nil && *input.Name != ""
		if named {
			current.Rename(*input.Name)
		}
		if input.Description != nil && (named || *input.Description != "") {
			current.Describe(input.Description)
		}
		if change != nil {
			if change.aws != nil {
				if err := assertAwsInputsAllowed(ctx, change.aws, st); err != nil {
					return err
				}
			}
			if change.provenProjectKeys != nil {
				// A project that moved onto this KMS during the vault check holds a key the new vault was never shown.
				proven := map[string]bool{}
				for _, blob := range change.provenProjectKeys {
					proven[base64.StdEncoding.EncodeToString(blob)] = true
				}
				held, err := st.ProjectKeys.FindWrappedDataKeys(ctx, key.ID)
				if err != nil {
					return err
				}
				for _, blob := range held {
					if !proven[base64.StdEncoding.EncodeToString(blob)] {
						return errutil.Conflict("A project started to use this external KMS while Infisical checked the new vault, so the vault was left unchanged. Try again.")
					}
				}
			}
			if err := current.ReplaceProviderInputs(encrypted, change.version, key); err != nil {
				return err
			}
		}
		updated = current
		return st.Keys.Save(ctx, current)
	})
	if err != nil {
		return nil, err
	}
	return details(updated, inputs), nil
}

func (s *ExternalKms) Delete(ctx context.Context, id uuid.UUID) (*ExternalKmsDetails, error) {
	found, err := s.Get(ctx, id)
	if err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		return st.Keys.Delete(ctx, id)
	})
	if err != nil {
		return nil, err
	}
	return found, nil
}

func (s *ExternalKms) Get(ctx context.Context, id uuid.UUID) (*ExternalKmsDetails, error) {
	key, orgCipher, err := s.requireExternal(ctx, id)
	if err != nil {
		return nil, err
	}
	inputs, err := openProviderInputs(key.ExternalRef(), orgCipher)
	if err != nil {
		return nil, err
	}
	return details(key, inputs), nil
}

func (s *ExternalKms) GetByName(ctx context.Context, orgID uuid.UUID, name string) (*ExternalKmsDetails, error) {
	keys, err := s.deps.Stores.Keys.Find(ctx, store.KeyFilter{OrgID: &orgID, Name: &name})
	if err != nil {
		return nil, err
	}
	if len(keys) == 0 || !keys[0].IsExternal() {
		return nil, errutil.NotFound("External KMS with name '%s' not found", name)
	}
	orgCipher, err := s.deps.DataKeys.OrganizationCipher(ctx, orgID)
	if err != nil {
		return nil, err
	}
	inputs, err := openProviderInputs(keys[0].ExternalRef(), orgCipher)
	if err != nil {
		return nil, err
	}
	return details(keys[0], inputs), nil
}

// List returns the org's external KMS keys without opening their inputs.
func (s *ExternalKms) List(ctx context.Context, orgID uuid.UUID) ([]*models.KmsKey, error) {
	external := true
	return s.deps.Stores.Keys.Find(ctx, store.KeyFilter{OrgID: &orgID, IsExternal: &external})
}

// FetchGcpKeys lists the keys a GCP credential can see in a region, before an external KMS exists for it.
func (s *ExternalKms) FetchGcpKeys(ctx context.Context, credential models.GcpCredential, region string) ([]string, error) {
	client, err := s.deps.Providers.Gcp(ctx, models.GcpInputs{Credential: credential, GcpRegion: region})
	if err != nil {
		return nil, providerError("GCP", err)
	}
	defer s.close(ctx, client)
	keys, err := client.ListKeys(ctx)
	if err != nil {
		return nil, providerError("GCP", err)
	}
	return keys, nil
}

func (s *ExternalKms) requireExternal(ctx context.Context, id uuid.UUID) (*models.KmsKey, *models.CipherPair, error) {
	key, err := s.deps.Stores.Keys.FindByID(ctx, id)
	if err != nil {
		return nil, nil, err
	}
	if key == nil || !key.IsExternal() {
		return nil, nil, externalKmsNotFound(id)
	}
	orgCipher, err := s.deps.DataKeys.OrganizationCipher(ctx, key.OrgID)
	return key, orgCipher, err
}

// validateNew checks new inputs against the provider and returns what to store.
func (s *ExternalKms) validateNew(ctx context.Context, provider models.ProviderInputs, orgID uuid.UUID) (*models.ProviderInputs, error) {
	switch provider.Type {
	case models.ProviderAws:
		awsInputs, err := models.NewAwsProviderInputs(orgID.String(), *provider.Aws)
		if err != nil {
			return nil, err
		}
		clientInputs, err := awsInputs.ToProviderInputs()
		if err != nil {
			return nil, err
		}
		client, err := s.deps.Providers.Aws(ctx, clientInputs)
		if err != nil {
			return nil, providerError("AWS", err)
		}
		defer s.close(ctx, client)
		stored, err := client.EnsureKey(ctx)
		if err != nil {
			return nil, providerError("AWS", err)
		}
		if err := client.ValidateConnection(ctx); err != nil {
			return nil, providerError("AWS", err)
		}
		return &models.ProviderInputs{Type: models.ProviderAws, Aws: &stored}, nil
	case models.ProviderGcp:
		client, err := s.deps.Providers.Gcp(ctx, *provider.Gcp)
		if err != nil {
			return nil, providerError("GCP", err)
		}
		defer s.close(ctx, client)
		if err := client.ValidateConnection(ctx); err != nil {
			return nil, providerError("GCP", err)
		}
		return &models.ProviderInputs{Type: models.ProviderGcp, Gcp: provider.Gcp}, nil
	case models.ProviderAzure:
		if err := provider.Azure.Validate(); err != nil {
			return nil, err
		}
		client, err := s.deps.Providers.Azure(ctx, *provider.Azure, nil)
		if err != nil {
			return nil, providerError("Azure", err)
		}
		defer s.close(ctx, client)
		if err := client.ValidateConnection(ctx); err != nil {
			return nil, providerError("Azure", err)
		}
		return &models.ProviderInputs{Type: models.ProviderAzure, Azure: provider.Azure}, nil
	}
	return nil, errutil.BadRequest("external kms provided is invalid: %s", provider.Type)
}

// overlay applies a partial update the way the API defines it: each top-level
// key sent replaces the stored one whole.
func overlay[T any](stored *T, changes map[string]json.RawMessage) (*T, error) {
	raw, err := json.Marshal(stored)
	if err != nil {
		return nil, err
	}
	merged := map[string]json.RawMessage{}
	if err := json.Unmarshal(raw, &merged); err != nil {
		return nil, err
	}
	for key, value := range changes {
		merged[key] = value
	}
	if raw, err = json.Marshal(merged); err != nil {
		return nil, err
	}
	result := new(T)
	if err := json.Unmarshal(raw, result); err != nil {
		return nil, errutil.Invalid("Invalid provider configuration", "provider", "inputs")
	}
	return result, nil
}

func (s *ExternalKms) validateUpdate(ctx context.Context, changes ProviderChanges, key *models.KmsKey, current *models.ProviderInputs) (*replacement, error) {
	ref := key.ExternalRef()
	if changes.Type != ref.Provider {
		return nil, errutil.BadRequest("KMS provider mismatch. Expected %s, got %s", changes.Type, ref.Provider)
	}
	switch changes.Type {
	case models.ProviderAws:
		stored := models.RestoreAwsProviderInputs(key.OrgID.String(), *current.Aws, ref.ProviderInputsVersion)
		merged, err := overlay(current.Aws, changes.Inputs)
		if err != nil {
			return nil, err
		}
		if err := merged.Validate(); err != nil {
			return nil, err
		}
		awsInputs, err := stored.WithChanges(*merged)
		if err != nil {
			return nil, err
		}
		if err := assertAwsInputsAllowed(ctx, awsInputs, s.deps.Stores); err != nil {
			return nil, err
		}
		clientInputs, err := awsInputs.ToProviderInputs()
		if err != nil {
			return nil, err
		}
		client, err := s.deps.Providers.Aws(ctx, clientInputs)
		if err != nil {
			return nil, err
		}
		defer s.close(ctx, client)
		if err := client.ValidateConnection(ctx); err != nil {
			return nil, providerError("AWS", err)
		}
		saved := awsInputs.Inputs()
		return &replacement{inputs: &models.ProviderInputs{Type: models.ProviderAws, Aws: &saved}, version: awsInputs.Version(), aws: awsInputs}, nil
	case models.ProviderGcp:
		merged, err := overlay(current.Gcp, changes.Inputs)
		if err != nil {
			return nil, err
		}
		client, err := s.deps.Providers.Gcp(ctx, *merged)
		if err != nil {
			return nil, providerError("GCP", err)
		}
		defer s.close(ctx, client)
		if err := client.ValidateConnection(ctx); err != nil {
			return nil, providerError("GCP", err)
		}
		return &replacement{inputs: &models.ProviderInputs{Type: models.ProviderGcp, Gcp: merged}, version: ref.ProviderInputsVersion}, nil
	case models.ProviderAzure:
		return s.validateAzureUpdate(ctx, changes.Inputs, key, current.Azure, ref.ProviderInputsVersion)
	}
	return nil, errutil.BadRequest("external kms provided is invalid: %s", changes.Type)
}

// validateAzureUpdate allows new credentials or a new vault holding the same
// key, never another key: projects hold data keys only that key opens. A new
// vault must open every wrapped project key before it replaces the old one.
func (s *ExternalKms) validateAzureUpdate(
	ctx context.Context, changes map[string]json.RawMessage, key *models.KmsKey, stored *models.AzureInputs, version int,
) (*replacement, error) {
	if len(changes) == 0 {
		return &replacement{inputs: &models.ProviderInputs{Type: models.ProviderAzure, Azure: stored}, version: version}, nil
	}
	merged, err := overlay(stored, changes)
	if err != nil {
		return nil, err
	}
	if err := merged.Validate(); err != nil {
		return nil, err
	}
	if !strings.EqualFold(merged.KeyName, stored.KeyName) {
		return nil, errutil.BadRequest("The key of an Azure Key Vault KMS can't be changed, because projects are encrypted with key '%s'. To use another key, add a new external KMS and switch each project to it.", stored.KeyName)
	}
	merged.KeyName = stored.KeyName
	vaultChanged := merged.VaultBaseURL != stored.VaultBaseURL
	if _, sentCredential := changes["credential"]; vaultChanged && !sentCredential {
		return nil, errutil.BadRequest("To change the vault of an Azure Key Vault KMS, send the credential, client secret included, in the same request.")
	}
	wrapped, err := s.deps.Stores.ProjectKeys.FindWrappedDataKeys(ctx, key.ID)
	if err != nil {
		return nil, err
	}
	client, err := s.deps.Providers.Azure(ctx, *merged, nil)
	if err != nil {
		return nil, providerError("Azure", err)
	}
	defer s.close(ctx, client)
	change := &replacement{inputs: &models.ProviderInputs{Type: models.ProviderAzure, Azure: merged}, version: version}
	switch {
	case len(wrapped) == 0:
		err = client.ValidateConnection(ctx)
	case vaultChanged:
		change.provenProjectKeys = wrapped
		err = client.ValidateUnwrap(ctx, wrapped)
	default:
		err = client.ValidateUnwrap(ctx, wrapped[:1])
	}
	if err != nil {
		return nil, providerError("Azure", err)
	}
	return change, nil
}

func (s *ExternalKms) close(ctx context.Context, client ProviderClient) {
	if err := client.Close(); err != nil {
		s.logger.WarnContext(ctx, "KMS: failed to close an external KMS client", "error", err)
	}
}

func sealProviderInputs(orgCipher *models.CipherPair, inputs *models.ProviderInputs) ([]byte, error) {
	var value any
	switch inputs.Type {
	case models.ProviderAws:
		value = inputs.Aws
	case models.ProviderGcp:
		value = inputs.Gcp
	case models.ProviderAzure:
		value = inputs.Azure
	}
	raw, err := json.Marshal(value)
	if err != nil {
		return nil, errutil.InternalServer("Failed to save the external KMS configuration").WithErrf("marshal provider inputs: %w", err)
	}
	return orgCipher.Encrypt(raw)
}

func details(key *models.KmsKey, inputs *models.ProviderInputs) *ExternalKmsDetails {
	ref := key.ExternalRef()
	return &ExternalKmsDetails{
		Key: key, Inputs: inputs,
		HasLegacyExternalID: inputs.Type == models.ProviderAws &&
			models.RestoreAwsProviderInputs(key.OrgID.String(), *inputs.Aws, ref.ProviderInputsVersion).HasLegacyExternalID(),
	}
}
