package service

import (
	"context"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// ExternalKMS encrypts with keys held by AWS, GCP or Azure. The provider
// inputs in ref are encrypted with the organization's data key, so every call
// receives that cipher. It is nil without the enterprise edition.
type ExternalKMS interface {
	// AssertInputsAllowed reads the database, so it runs before any provider call.
	AssertInputsAllowed(ctx context.Context, ref *models.ExternalKeyRef, orgCipher *models.CipherPair, stores Stores) error
	Encrypt(ctx context.Context, ref *models.ExternalKeyRef, orgCipher *models.CipherPair, plainText []byte) ([]byte, error)
	Decrypt(ctx context.Context, ref *models.ExternalKeyRef, orgCipher *models.CipherPair, cipherText []byte) ([]byte, error)
}

// keyCipher encrypts and decrypts with a KMS key, whether its material is
// internal (wrapped by the root key) or held by an external provider.
type keyCipher struct {
	stores   Stores
	rootKey  *models.RootKey
	external ExternalKMS
}

func notFoundKey(id uuid.UUID) error {
	return errutil.NotFound("KMS with ID '%s' not found", id)
}

// requireKey returns the key or a not-found error.
func requireKey(ctx context.Context, stores Stores, id uuid.UUID) (*models.KmsKey, error) {
	key, err := stores.Keys.FindByID(ctx, id)
	if err != nil {
		return nil, err
	}
	if key == nil {
		return nil, notFoundKey(id)
	}
	return key, nil
}

func (c *keyCipher) requireExternal() (ExternalKMS, error) {
	if c.external == nil {
		return nil, errutil.BadRequest("External KMS keys require the Infisical enterprise edition.")
	}
	return c.external, nil
}

// on returns the same cipher reading through other stores, a transaction's for a joined call.
func (c *keyCipher) on(stores Stores) *keyCipher {
	return &keyCipher{stores: stores, rootKey: c.rootKey, external: c.external}
}

func (c *keyCipher) encrypt(ctx context.Context, key *models.KmsKey, plainText []byte) ([]byte, error) {
	ref := key.ExternalRef()
	if ref == nil {
		return key.Encrypt(c.rootKey, plainText)
	}
	provider, orgCipher, err := c.externalAccess(ctx, key, ref)
	if err != nil {
		return nil, err
	}
	return provider.Encrypt(ctx, ref, orgCipher, plainText)
}

func (c *keyCipher) decrypt(ctx context.Context, key *models.KmsKey, cipherText []byte) ([]byte, error) {
	ref := key.ExternalRef()
	if ref != nil {
		provider, orgCipher, err := c.externalAccess(ctx, key, ref)
		if err != nil {
			return nil, err
		}
		return provider.Decrypt(ctx, ref, orgCipher, cipherText)
	}
	versions, err := key.Versions(c.rootKey, nil)
	if err != nil {
		return nil, err
	}
	decoded := models.DecodeCiphertext(cipherText)
	plain, ok, err := versions.TryDecrypt(decoded)
	if err != nil || ok {
		return plain, err
	}
	// Most keys never rotate, so the rotated-out versions are read only after the current one misses.
	archived := []*models.KeyVersion{}
	if key.Internal != nil {
		if archived, err = c.stores.KeyVersions.ListByInternalKmsID(ctx, key.Internal.ID); err != nil {
			return nil, err
		}
		if archived == nil {
			archived = []*models.KeyVersion{}
		}
	}
	versions.SetArchived(archived)
	return versions.Decrypt(decoded)
}

func (c *keyCipher) externalAccess(ctx context.Context, key *models.KmsKey, ref *models.ExternalKeyRef) (ExternalKMS, *models.CipherPair, error) {
	provider, err := c.requireExternal()
	if err != nil {
		return nil, nil, err
	}
	orgCipher, err := c.existingOrgCipher(ctx, key.OrgID)
	if err != nil {
		return nil, nil, err
	}
	if err := provider.AssertInputsAllowed(ctx, ref, orgCipher, c.stores); err != nil {
		return nil, nil, err
	}
	return provider, orgCipher, nil
}

func (c *keyCipher) openDataKey(ctx context.Context, key *models.KmsKey, encryptedDataKey []byte) (*models.DataKey, error) {
	plain, err := c.decrypt(ctx, key, encryptedDataKey)
	if err != nil {
		return nil, err
	}
	return models.DataKeyFromBytes(plain), nil
}

func (c *keyCipher) sealDataKey(ctx context.Context, key *models.KmsKey, dataKey *models.DataKey) ([]byte, error) {
	return c.encrypt(ctx, key, dataKey.ExportForWrapping())
}

// existingOrgCipher opens the organization's data key without creating one:
// an external key can only exist once its organization has a data key.
func (c *keyCipher) existingOrgCipher(ctx context.Context, orgID uuid.UUID) (*models.CipherPair, error) {
	orgKey, err := c.stores.OrganizationKeys.Find(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if orgKey == nil || !orgKey.HasDataKey() {
		return nil, errutil.BadRequest("Invalid organization KMS")
	}
	material, err := orgKey.Material()
	if err != nil {
		return nil, err
	}
	kmsKey, err := requireKey(ctx, c.stores, material.KmsKeyID)
	if err != nil {
		return nil, err
	}
	dataKey, err := c.openDataKey(ctx, kmsKey, material.EncryptedDataKey)
	if err != nil {
		return nil, err
	}
	return dataKey.CipherPair(), nil
}
