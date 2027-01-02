package service

import (
	"context"
	"encoding/json"
	"errors"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// ProviderClient is a connection to one key at AWS, GCP or Azure. Close it when done.
type ProviderClient interface {
	ValidateConnection(ctx context.Context) error
	Encrypt(ctx context.Context, plainText []byte) ([]byte, error)
	Decrypt(ctx context.Context, cipherText []byte) ([]byte, error)
	Close() error
}

type AwsClient interface {
	ProviderClient
	// EnsureKey creates an AWS KMS key when the inputs name none, and returns the inputs with its ID.
	EnsureKey(ctx context.Context) (models.AwsInputs, error)
}

type GcpClient interface {
	ProviderClient
	// ListKeys lists the crypto keys of every key ring in the client's region.
	ListKeys(ctx context.Context) ([]string, error)
}

type AzureClient interface {
	ProviderClient
	// ValidateUnwrap proves the vault still opens project keys wrapped earlier.
	ValidateUnwrap(ctx context.Context, wrappedKeys [][]byte) error
}

// Providers opens provider clients. kmsID is nil while an Azure configuration
// is being validated before it is saved.
type Providers interface {
	Aws(ctx context.Context, inputs models.AwsInputs) (AwsClient, error)
	Gcp(ctx context.Context, inputs models.GcpInputs) (GcpClient, error)
	Azure(ctx context.Context, inputs models.AzureInputs, kmsID *uuid.UUID) (AzureClient, error)
}

// openProviderInputs decrypts and validates the inputs stored for an external key.
func openProviderInputs(ref *models.ExternalKeyRef, orgCipher *models.CipherPair) (*models.ProviderInputs, error) {
	raw, err := orgCipher.Decrypt(ref.EncryptedProviderInputs)
	if err != nil {
		return nil, err
	}
	inputs := &models.ProviderInputs{Type: ref.Provider}
	switch ref.Provider {
	case models.ProviderAws:
		inputs.Aws = &models.AwsInputs{}
		err = json.Unmarshal(raw, inputs.Aws)
	case models.ProviderGcp:
		inputs.Gcp = &models.GcpInputs{}
		err = json.Unmarshal(raw, inputs.Gcp)
	case models.ProviderAzure:
		inputs.Azure = &models.AzureInputs{}
		err = json.Unmarshal(raw, inputs.Azure)
	default:
		return nil, errutil.BadRequest("Invalid KMS provider.")
	}
	if err != nil {
		return nil, errutil.InternalServer("Failed to read the external KMS configuration").WithErrf("externalKms(id=%s) inputs: %w", ref.KmsKeyID, err)
	}
	if err := inputs.Validate(); err != nil {
		return nil, err
	}
	return inputs, nil
}

// assertAwsInputsAllowed refuses a legacy AWS external ID that is another
// org's ID or one of its project IDs: it would let this org assume a role
// whose trust policy names the other org.
func assertAwsInputsAllowed(ctx context.Context, inputs *models.AwsProviderInputs, stores Stores) error {
	check := inputs.LegacyExternalIDToCheck()
	if check == nil {
		return nil
	}
	isOrganization := false
	if check.MayBeOrganization {
		var err error
		if isOrganization, err = stores.OrganizationKeys.IsOrganization(ctx, check.ExternalID); err != nil {
			return err
		}
	}
	projectOrgID, err := stores.ProjectKeys.FindOrgIDIncludingPendingDeletion(ctx, check.ExternalID)
	if err != nil {
		return err
	}
	return inputs.AssertNotForeign(isOrganization, projectOrgID)
}

// providerError keeps an error that already carries a status and turns any
// other provider failure into a 400 naming the provider.
func providerError(provider string, err error) error {
	var known *errutil.Error
	if errors.As(err, &known) {
		return err
	}
	return errutil.BadRequest("%s error: %s", provider, err.Error()).WithErrf("%s provider: %w", provider, err)
}
