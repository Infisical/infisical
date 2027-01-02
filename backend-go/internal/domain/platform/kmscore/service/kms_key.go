package service

import (
	"context"
	"log/slog"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/domain/platform/kmscore/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// KmsKeyDeps are the dependencies of KmsKeys.
type KmsKeyDeps struct {
	Tx pgtx.Runner[Stores]
	// Stores read outside a transaction.
	Stores  Stores
	RootKey *models.RootKey
	// External is nil without the enterprise edition.
	External ExternalKMS
}

// KmsKeys manages KMS keys and runs cryptographic operations with them. It
// checks no permission: the products that expose keys (KMS, PKI, SSH, KMIP)
// authorize their own callers first.
type KmsKeys struct {
	logger *slog.Logger
	deps   *KmsKeyDeps
	cipher *keyCipher
}

func NewKmsKeys(logger *slog.Logger, deps *KmsKeyDeps) *KmsKeys {
	return &KmsKeys{
		logger: logger.With(slog.String("service", "kms-key")), deps: deps,
		cipher: &keyCipher{stores: deps.Stores, rootKey: deps.RootKey, external: deps.External},
	}
}

// Within returns the service joined to a caller's transaction, so it reads
// keys the caller inserted but has not committed.
func (s *KmsKeys) Within(tx *pgtx.Tx, stores Stores) *KmsKeys {
	deps := *s.deps
	deps.Tx, deps.Stores = s.deps.Tx.Within(tx), stores
	return &KmsKeys{logger: s.logger, deps: &deps, cipher: s.cipher.on(stores)}
}

// GenerateKeyInput describes a key to generate. Zero Algorithm and Usage mean
// AES-256-GCM for encrypt/decrypt; nil flags take the defaults of
// models.NewInternalKeyInput.
type GenerateKeyInput struct {
	OrgID                uuid.UUID
	ProjectID            *string
	Name                 string
	Description          *string
	Algorithm            string
	Usage                models.KeyUsage
	IsReserved           *bool
	IsExportable         *bool
	HasDeleteProtection  *bool
	IsPublicKeyPublished *bool
}

func (s *KmsKeys) Generate(ctx context.Context, input GenerateKeyInput) (*models.KmsKeyDetails, error) {
	if input.Algorithm == "" {
		input.Algorithm = models.AlgorithmAES256GCM
	}
	if input.Usage == "" {
		input.Usage = models.KeyUsageEncryptDecrypt
	}
	material, err := models.GenerateKeyMaterial(input.Usage, input.Algorithm)
	if err != nil {
		return nil, err
	}
	key, err := models.NewInternalKey(models.NewInternalKeyInput{
		OrgID: input.OrgID, ProjectID: input.ProjectID, Name: input.Name, Description: input.Description,
		Material: material, IsReserved: input.IsReserved, IsExportable: input.IsExportable,
		HasDeleteProtection: input.HasDeleteProtection, IsPublicKeyPublished: input.IsPublicKeyPublished,
	}, s.deps.RootKey)
	if err != nil {
		return nil, err
	}
	return s.insert(ctx, key)
}

// ImportKeyInput describes caller-supplied key material to store as a project key.
type ImportKeyInput struct {
	OrgID               uuid.UUID
	ProjectID           string
	Name                string
	Key                 []byte
	Algorithm           string
	Usage               models.KeyUsage
	IsReserved          bool
	IsExportable        *bool
	HasDeleteProtection *bool
	// KmipMetadata is the raw JSON object, nil when there is none.
	KmipMetadata []byte
}

func (s *KmsKeys) Import(ctx context.Context, input ImportKeyInput) (*models.KmsKeyDetails, error) {
	material, err := models.ImportKeyMaterial(input.Key, input.Usage, input.Algorithm)
	if err != nil {
		return nil, err
	}
	key, err := models.NewInternalKey(models.NewInternalKeyInput{
		OrgID: input.OrgID, ProjectID: &input.ProjectID, Name: input.Name, Material: material,
		IsReserved: &input.IsReserved, IsExportable: input.IsExportable,
		HasDeleteProtection: input.HasDeleteProtection, KmipMetadata: input.KmipMetadata,
	}, s.deps.RootKey)
	if err != nil {
		return nil, err
	}
	return s.insert(ctx, key)
}

func (s *KmsKeys) insert(ctx context.Context, key *models.KmsKey) (*models.KmsKeyDetails, error) {
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		return st.Keys.Insert(ctx, key)
	})
	if err != nil {
		return nil, err
	}
	return key.Details(), nil
}

// Rotate gives the key new material and archives the old, which keeps
// decrypting what it encrypted. It returns the new version number.
func (s *KmsKeys) Rotate(ctx context.Context, id uuid.UUID) (int, error) {
	version := 0
	err := s.update(ctx, id, func(ctx context.Context, st Stores, key *models.KmsKey) error {
		archived, err := key.Rotate(s.deps.RootKey)
		if err != nil {
			return err
		}
		version = key.Internal.Version
		return st.KeyVersions.Insert(ctx, archived)
	})
	return version, err
}

// KeyAttributes are the changes to apply; nil fields are left as they are.
type KeyAttributes struct {
	Name *string
	// Description changes only when SetDescription is true, so it can be cleared.
	Description          *string
	SetDescription       bool
	IsDisabled           *bool
	HasDeleteProtection  *bool
	IsExportable         *bool
	IsPublicKeyPublished *bool
	// KmipMetadata changes only when SetKmipMetadata is true, so it can be cleared.
	KmipMetadata    []byte
	SetKmipMetadata bool
}

func (s *KmsKeys) UpdateAttributes(ctx context.Context, id uuid.UUID, attributes KeyAttributes) (*models.KmsKeyDetails, error) {
	var details *models.KmsKeyDetails
	err := s.update(ctx, id, func(_ context.Context, _ Stores, key *models.KmsKey) error {
		if attributes.Name != nil {
			key.Rename(*attributes.Name)
		}
		if attributes.SetDescription {
			key.Describe(attributes.Description)
		}
		if attributes.IsDisabled != nil {
			key.SetDisabled(*attributes.IsDisabled)
		}
		if attributes.HasDeleteProtection != nil {
			key.SetDeleteProtection(*attributes.HasDeleteProtection)
		}
		if attributes.IsExportable != nil {
			key.SetExportable(*attributes.IsExportable)
		}
		if attributes.IsPublicKeyPublished != nil {
			key.SetPublicKeyPublished(*attributes.IsPublicKeyPublished)
		}
		if attributes.SetKmipMetadata {
			key.SetKmipMetadata(attributes.KmipMetadata)
		}
		details = key.Details()
		return nil
	})
	return details, err
}

// update locks the key, applies change and saves it.
func (s *KmsKeys) update(ctx context.Context, id uuid.UUID, change func(ctx context.Context, st Stores, key *models.KmsKey) error) error {
	return s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		key, err := st.Keys.FindForUpdate(ctx, id)
		if err != nil {
			return err
		}
		if key == nil {
			return notFoundKey(id)
		}
		if err := change(ctx, st, key); err != nil {
			return err
		}
		return st.Keys.Save(ctx, key)
	})
}

// Delete returns nil details, and deletes nothing, when the key has delete protection.
func (s *KmsKeys) Delete(ctx context.Context, id uuid.UUID) (*models.KmsKeyDetails, error) {
	var details *models.KmsKeyDetails
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		key, err := st.Keys.FindForUpdate(ctx, id)
		if err != nil {
			return err
		}
		if key == nil {
			return notFoundKey(id)
		}
		if key.HasDeleteProtection {
			return nil
		}
		details = key.Details()
		return st.Keys.Delete(ctx, id)
	})
	if err != nil {
		return nil, err
	}
	return details, nil
}

// DeleteMany returns how many keys were deleted.
func (s *KmsKeys) DeleteMany(ctx context.Context, ids []uuid.UUID) (int, error) {
	if len(ids) == 0 {
		return 0, nil
	}
	deleted := 0
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
		var err error
		deleted, err = st.Keys.DeleteMany(ctx, ids)
		return err
	})
	return deleted, err
}

// KeySummary identifies a key without its settings.
type KeySummary struct {
	ID         uuid.UUID
	Name       string
	OrgID      uuid.UUID
	IsExternal bool
}

// Get fails with not found when the key does not exist.
func (s *KmsKeys) Get(ctx context.Context, id uuid.UUID) (*KeySummary, error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return nil, err
	}
	return &KeySummary{ID: key.ID, Name: key.Name, OrgID: key.OrgID, IsExternal: key.IsExternal()}, nil
}

// Find returns nil when the key does not exist.
func (s *KmsKeys) Find(ctx context.Context, id uuid.UUID) (*models.KmsKeyDetails, error) {
	key, err := s.deps.Stores.Keys.FindByID(ctx, id)
	if err != nil || key == nil {
		return nil, err
	}
	return key.Details(), nil
}

// FindPublished returns the key only when its public key is published and its
// project is not being deleted.
func (s *KmsKeys) FindPublished(ctx context.Context, id uuid.UUID) (*models.KmsKeyDetails, error) {
	key, err := s.deps.Stores.Keys.FindPublishedByID(ctx, id)
	if err != nil || key == nil {
		return nil, err
	}
	return key.Details(), nil
}

func (s *KmsKeys) FindAll(ctx context.Context, filter store.KeyFilter) ([]*models.KmsKeyDetails, error) {
	keys, err := s.deps.Stores.Keys.Find(ctx, filter)
	if err != nil {
		return nil, err
	}
	return keyDetails(keys), nil
}

// ListProjectKeysInput pages a project's keys by name. Limit 0 returns every key.
type ListProjectKeysInput struct {
	ProjectID  string
	Offset     int
	Limit      int
	Descending bool
	Search     string
}

func (s *KmsKeys) ListProjectKeys(ctx context.Context, input ListProjectKeysInput) ([]*models.KmsKeyDetails, int, error) {
	keys, total, err := s.deps.Stores.Keys.ListProjectKeys(ctx, store.KeyPageQuery{
		ProjectID: input.ProjectID, Offset: input.Offset, Limit: input.Limit,
		OrderBy: "name", Descending: input.Descending, Search: input.Search,
	})
	if err != nil {
		return nil, 0, err
	}
	return keyDetails(keys), total, nil
}

func keyDetails(keys []*models.KmsKey) []*models.KmsKeyDetails {
	details := make([]*models.KmsKeyDetails, len(keys))
	for i, key := range keys {
		details[i] = key.Details()
	}
	return details
}

func (s *KmsKeys) CountProjectKeysInOrg(ctx context.Context, orgID uuid.UUID, projectType string) (int, error) {
	return s.deps.Stores.Keys.CountProjectKeysInOrg(ctx, orgID, projectType)
}

// KeyMaterial exports the key's raw material, refused for a key that is not exportable.
func (s *KmsKeys) KeyMaterial(ctx context.Context, id uuid.UUID) ([]byte, error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return nil, err
	}
	return key.ExportMaterial(s.deps.RootKey, "")
}

// ExportedKey is one key of a bulk export.
type ExportedKey struct {
	ID       uuid.UUID
	Name     string
	Material []byte
}

// BulkKeyMaterial exports the keys that exist; unknown IDs are skipped.
func (s *KmsKeys) BulkKeyMaterial(ctx context.Context, ids []uuid.UUID) ([]ExportedKey, error) {
	if len(ids) == 0 {
		return []ExportedKey{}, nil
	}
	keys, err := s.deps.Stores.Keys.Find(ctx, store.KeyFilter{IDs: ids})
	if err != nil {
		return nil, err
	}
	exported := make([]ExportedKey, len(keys))
	for i, key := range keys {
		material, err := key.ExportMaterial(s.deps.RootKey, " [kmsId="+key.ID.String()+"]")
		if err != nil {
			return nil, err
		}
		exported[i] = ExportedKey{ID: key.ID, Name: key.Name, Material: material}
	}
	return exported, nil
}

// Encrypt encrypts with an internal or external key.
func (s *KmsKeys) Encrypt(ctx context.Context, id uuid.UUID, plainText []byte) ([]byte, error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return nil, err
	}
	return s.cipher.encrypt(ctx, key, plainText)
}

// Decrypt opens ciphertext of any version of the key.
func (s *KmsKeys) Decrypt(ctx context.Context, id uuid.UUID, cipherText []byte) ([]byte, error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return nil, err
	}
	return s.cipher.decrypt(ctx, key, cipherText)
}

func (s *KmsKeys) PublicKey(ctx context.Context, id uuid.UUID) ([]byte, error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return nil, err
	}
	return key.PublicKey(s.deps.RootKey)
}

func (s *KmsKeys) Sign(ctx context.Context, id uuid.UUID, data []byte, algorithm models.SigningAlgorithm, isDigest bool) ([]byte, error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return nil, err
	}
	return key.Sign(s.deps.RootKey, data, algorithm, isDigest)
}

func (s *KmsKeys) Verify(ctx context.Context, id uuid.UUID, data, signature []byte, algorithm models.SigningAlgorithm, isDigest bool) (bool, error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return false, err
	}
	return key.Verify(s.deps.RootKey, data, signature, algorithm, isDigest)
}

// GenerateMac returns the MAC and the HMAC algorithm of the key.
func (s *KmsKeys) GenerateMac(ctx context.Context, id uuid.UUID, data []byte) ([]byte, string, error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return nil, "", err
	}
	return key.GenerateMac(s.deps.RootKey, data)
}

// VerifyMac reports whether mac matches, and the HMAC algorithm of the key.
func (s *KmsKeys) VerifyMac(ctx context.Context, id uuid.UUID, data, mac []byte) (bool, string, error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return false, "", err
	}
	return key.VerifyMac(s.deps.RootKey, data, mac)
}

// Encapsulate returns an ML-KEM ciphertext, its shared secret and the KEM algorithm of the key.
func (s *KmsKeys) Encapsulate(ctx context.Context, id uuid.UUID) (ciphertext, sharedSecret []byte, algorithm string, err error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return nil, nil, "", err
	}
	return key.Encapsulate(s.deps.RootKey)
}

func (s *KmsKeys) Decapsulate(ctx context.Context, id uuid.UUID, ciphertext []byte) (sharedSecret []byte, algorithm string, err error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return nil, "", err
	}
	return key.Decapsulate(s.deps.RootKey, ciphertext)
}

func (s *KmsKeys) WrapKey(ctx context.Context, id uuid.UUID, plaintext []byte) (wrappedKey []byte, algorithm string, err error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return nil, "", err
	}
	return key.WrapKey(s.deps.RootKey, plaintext)
}

// UnwrapKey fails with models.ErrWrappedKeyInvalid when the wrapped key was not made for this key.
func (s *KmsKeys) UnwrapKey(ctx context.Context, id uuid.UUID, wrappedKey []byte) (plaintext []byte, algorithm string, err error) {
	key, err := requireKey(ctx, s.deps.Stores, id)
	if err != nil {
		return nil, "", err
	}
	return key.UnwrapKey(s.deps.RootKey, wrappedKey)
}
