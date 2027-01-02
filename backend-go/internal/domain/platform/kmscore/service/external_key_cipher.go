package service

import (
	"context"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// ExternalKeyCipher encrypts and decrypts with a key held by AWS, GCP or
// Azure. It is the ExternalKMS the data key and KMS key services use.
type ExternalKeyCipher struct {
	providers Providers
}

func NewExternalKeyCipher(providers Providers) *ExternalKeyCipher {
	return &ExternalKeyCipher{providers: providers}
}

func (c *ExternalKeyCipher) AssertInputsAllowed(ctx context.Context, ref *models.ExternalKeyRef, orgCipher *models.CipherPair, stores Stores) error {
	opened, err := openProviderInputs(ref, orgCipher)
	if err != nil || opened.Type != models.ProviderAws {
		return err
	}
	return assertAwsInputsAllowed(ctx, models.RestoreAwsProviderInputs(ref.OrgID.String(), *opened.Aws, ref.ProviderInputsVersion), stores)
}

func (c *ExternalKeyCipher) Encrypt(ctx context.Context, ref *models.ExternalKeyRef, orgCipher *models.CipherPair, plainText []byte) ([]byte, error) {
	client, err := c.client(ctx, ref, orgCipher)
	if err != nil {
		return nil, err
	}
	defer client.Close() //nolint:errcheck // the result of the call is what matters; a failed close leaks nothing the caller can act on
	return client.Encrypt(ctx, plainText)
}

func (c *ExternalKeyCipher) Decrypt(ctx context.Context, ref *models.ExternalKeyRef, orgCipher *models.CipherPair, cipherText []byte) ([]byte, error) {
	client, err := c.client(ctx, ref, orgCipher)
	if err != nil {
		return nil, err
	}
	defer client.Close() //nolint:errcheck // see Encrypt
	return client.Decrypt(ctx, cipherText)
}

func (c *ExternalKeyCipher) client(ctx context.Context, ref *models.ExternalKeyRef, orgCipher *models.CipherPair) (ProviderClient, error) {
	opened, err := openProviderInputs(ref, orgCipher)
	if err != nil {
		return nil, err
	}
	switch opened.Type {
	case models.ProviderAws:
		inputs, err := models.RestoreAwsProviderInputs(ref.OrgID.String(), *opened.Aws, ref.ProviderInputsVersion).ToProviderInputs()
		if err != nil {
			return nil, err
		}
		return c.providers.Aws(ctx, inputs)
	case models.ProviderGcp:
		return c.providers.Gcp(ctx, *opened.Gcp)
	case models.ProviderAzure:
		return c.providers.Azure(ctx, *opened.Azure, &ref.KmsKeyID)
	}
	return nil, errutil.BadRequest("Invalid KMS provider: %s", opened.Type)
}
