package service

import (
	"context"
	"errors"
	"strings"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/cmek/models"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// projectKeyFor guards encrypt and decrypt, which the TS service also allows on a project key
// backed by an external KMS. It returns the key's project.
func (s *Service) projectKeyFor(ctx context.Context, actor *auth.Identity, id uuid.UUID, action Action) (string, error) {
	details, err := s.deps.Reader.Find(ctx, id)
	if err != nil {
		return "", err
	}
	if details == nil || details.OrgID != actor.OrgID {
		return "", keyNotFound(id)
	}
	if details.ProjectID == nil || details.IsReserved {
		return "", errNotCustomerManaged
	}
	if details.IsDisabled {
		return "", errKeyDisabled
	}
	if _, err := s.assertPermission(ctx, actor, *details.ProjectID, action); err != nil {
		return "", err
	}
	return *details.ProjectID, nil
}

// Encrypt returns the ciphertext and the key's project.
func (s *Service) Encrypt(ctx context.Context, actor *auth.Identity, id uuid.UUID, plaintext []byte) ([]byte, string, error) {
	projectID, err := s.projectKeyFor(ctx, actor, id, ActionEncrypt)
	if err != nil {
		return nil, "", err
	}
	ciphertext, err := s.deps.Crypto.Encrypt(ctx, id, plaintext)
	return ciphertext, projectID, err
}

// Decrypt returns the plaintext and the key's project.
func (s *Service) Decrypt(ctx context.Context, actor *auth.Identity, id uuid.UUID, ciphertext []byte) ([]byte, string, error) {
	projectID, err := s.projectKeyFor(ctx, actor, id, ActionDecrypt)
	if err != nil {
		return nil, "", err
	}
	plaintext, err := s.deps.Crypto.Decrypt(ctx, id, ciphertext)
	// The ciphertext is caller input, so a blob no key version authenticates is a bad request, not a server fault.
	if errors.Is(err, kmsmodels.ErrCiphertextUndecryptable) {
		return nil, "", errutil.BadRequest("The ciphertext could not be decrypted with this key. Check that it was encrypted with this key and has not been modified.")
	}
	return plaintext, projectID, err
}

// SigningAlgorithms lists the signing algorithms the key accepts.
func (s *Service) SigningAlgorithms(ctx context.Context, actor *auth.Identity, id uuid.UUID) ([]kmsmodels.SigningAlgorithm, *models.Key, error) {
	key, err := s.findCmek(ctx, actor, id, keyNotFound)
	if err != nil {
		return nil, nil, err
	}
	if key.IsDisabled {
		return nil, nil, errKeyDisabled
	}
	ability, err := s.deps.Permission.KmsPermission(ctx, actor, key.ProjectID)
	if err != nil {
		return nil, nil, err
	}
	if err := assertCanReadPublicKeyInfo(ability, kmsmodels.KeyUsageSignVerify); err != nil {
		return nil, nil, err
	}
	if key.KeyUsage != kmsmodels.KeyUsageSignVerify {
		return nil, nil, errutil.BadRequest("Key with ID '%s' is not intended for signing", id)
	}
	algorithms := kmsmodels.SigningAlgorithmsFor(key.Algorithm)
	if len(algorithms) == 0 {
		return nil, nil, errutil.BadRequest("Unsupported encryption algorithm: %s", key.Algorithm)
	}
	return algorithms, key, nil
}

// PublicKey returns the SubjectPublicKeyInfo DER public key of an asymmetric key.
func (s *Service) PublicKey(ctx context.Context, actor *auth.Identity, id uuid.UUID) ([]byte, *models.Key, error) {
	key, err := s.findCmek(ctx, actor, id, keyNotFound)
	if err != nil {
		return nil, nil, err
	}
	ability, err := s.deps.Permission.KmsPermission(ctx, actor, key.ProjectID)
	if err != nil {
		return nil, nil, err
	}
	if err := assertCanReadPublicKeyInfo(ability, key.KeyUsage); err != nil {
		return nil, nil, err
	}
	if key.IsDisabled {
		return nil, nil, errKeyDisabled
	}
	publicKey, err := s.deps.Crypto.PublicKey(ctx, id)
	return publicKey, key, err
}

var errNotExportable = errutil.BadRequest("You are not allowed to export this key")

// PrivateKey exports the key material of an exportable key.
func (s *Service) PrivateKey(ctx context.Context, actor *auth.Identity, id uuid.UUID) ([]byte, *models.Key, error) {
	key, err := s.enabledCmekFor(ctx, actor, id, ActionExportPrivateKey)
	if err != nil {
		return nil, nil, err
	}
	if !key.IsExportable {
		return nil, nil, errNotExportable
	}
	material, err := s.deps.Crypto.KeyMaterial(ctx, id)
	return material, key, err
}

// ExportedKey is one key of a bulk export. PublicKey is nil for symmetric and MAC keys.
type ExportedKey struct {
	Key        *models.Key
	PrivateKey []byte
	PublicKey  []byte
}

// BulkExport exports several keys of one project, all or nothing.
func (s *Service) BulkExport(ctx context.Context, actor *auth.Identity, ids []uuid.UUID) ([]ExportedKey, string, error) {
	if len(ids) == 0 {
		return nil, "", errutil.BadRequest("At least one key ID is required")
	}
	unique := make([]uuid.UUID, 0, len(ids))
	seen := map[uuid.UUID]bool{}
	for _, id := range ids {
		if !seen[id] {
			seen[id] = true
			unique = append(unique, id)
		}
	}
	details, err := s.deps.Reader.FindNonReserved(ctx, unique)
	if err != nil {
		return nil, "", err
	}
	found := map[uuid.UUID]*kmsmodels.KmsKeyDetails{}
	for _, d := range details {
		if !d.IsReserved && !d.IsExternal && d.OrgID == actor.OrgID {
			found[d.ID] = d
		}
	}
	if len(found) == 0 {
		return nil, "", errutil.NotFound("No keys found for the provided IDs")
	}
	if len(found) != len(unique) {
		var missing []string
		for _, id := range unique {
			if found[id] == nil {
				missing = append(missing, id.String())
			}
		}
		return nil, "", errutil.NotFound("Keys not found for IDs: %s", strings.Join(missing, ", "))
	}

	keys := make([]*models.Key, 0, len(details))
	for _, d := range details {
		if found[d.ID] == nil {
			continue
		}
		key := models.FromKmsKey(d)
		if key == nil {
			return nil, "", errutil.BadRequest(`Key with ID "%s" is not customer managed`, d.ID)
		}
		if key.IsDisabled {
			return nil, "", errutil.BadRequest(`Key with ID "%s" is disabled`, d.ID)
		}
		if key.ProjectID != keys0ProjectID(keys, key) {
			return nil, "", errutil.BadRequest("All keys must belong to the same project")
		}
		keys = append(keys, key)
	}
	projectID := keys[0].ProjectID
	if _, err := s.assertPermission(ctx, actor, projectID, ActionExportPrivateKey); err != nil {
		return nil, "", err
	}
	for _, key := range keys {
		if !key.IsExportable {
			return nil, "", errNotExportable
		}
	}

	exported := make([]ExportedKey, len(keys))
	for i, key := range keys {
		material, err := s.deps.Crypto.KeyMaterial(ctx, key.ID)
		if err != nil {
			return nil, "", err
		}
		exported[i] = ExportedKey{Key: key, PrivateKey: material}
		if models.HasPublicKey(key.KeyUsage) {
			if exported[i].PublicKey, err = s.deps.Crypto.PublicKey(ctx, key.ID); err != nil {
				return nil, "", err
			}
		}
	}
	return exported, projectID, nil
}

func keys0ProjectID(keys []*models.Key, fallback *models.Key) string {
	if len(keys) == 0 {
		return fallback.ProjectID
	}
	return keys[0].ProjectID
}

// ImportEntry is one key of a bulk import.
type ImportEntry struct {
	Name                string
	KeyUsage            kmsmodels.KeyUsage
	Algorithm           string
	Material            []byte
	IsExportable        bool
	HasDeleteProtection bool
}

type ImportedKey struct {
	ID   uuid.UUID
	Name string
}

// ImportFailure says why one entry of a bulk import was not imported.
type ImportFailure struct {
	Name    string
	Message string
}

// BulkImport imports each entry on its own: one failing entry does not stop the others.
func (s *Service) BulkImport(ctx context.Context, actor *auth.Identity, projectID string, entries []ImportEntry) ([]ImportedKey, []ImportFailure, error) {
	if _, err := s.assertPermission(ctx, actor, projectID, ActionCreate); err != nil {
		return nil, nil, err
	}
	pqcLicensed := true
	for _, entry := range entries {
		if models.IsPQCAlgorithm(entry.Algorithm) {
			var err error
			if pqcLicensed, err = s.deps.Plan.HasKmsPqc(ctx, actor.OrgID); err != nil {
				return nil, nil, err
			}
			break
		}
	}

	imported, failures := []ImportedKey{}, []ImportFailure{}
	for _, entry := range entries {
		if models.IsPQCAlgorithm(entry.Algorithm) && !pqcLicensed {
			failures = append(failures, ImportFailure{Name: entry.Name, Message: pqcUnlicensedMessage})
			continue
		}
		details, err := s.deps.Writer.Import(ctx, NewKey{
			OrgID: actor.OrgID, ProjectID: projectID, Name: entry.Name, KeyUsage: entry.KeyUsage, Algorithm: entry.Algorithm,
			Material: entry.Material, IsExportable: entry.IsExportable, HasDeleteProtection: entry.HasDeleteProtection,
		})
		if err != nil {
			failures = append(failures, ImportFailure{Name: entry.Name, Message: s.importFailureMessage(ctx, projectID, entry.Name, err)})
			continue
		}
		imported = append(imported, ImportedKey{ID: details.ID, Name: details.Name})
	}
	return imported, failures, nil
}

func (s *Service) importFailureMessage(ctx context.Context, projectID, name string, err error) string {
	if errors.Is(err, ErrKeyNameTaken) {
		return `A key with the name "` + name + `" already exists in this project`
	}
	var refusal *errutil.Error
	if errors.As(err, &refusal) && refusal.Status == 400 {
		return refusal.Message
	}
	s.logger.ErrorContext(ctx, "bulkImportKeys: unexpected error importing KMS key", "projectId", projectID, "keyName", name, "error", err)
	return "Failed to import key"
}

func (s *Service) Sign(ctx context.Context, actor *auth.Identity, id uuid.UUID, data []byte, algorithm kmsmodels.SigningAlgorithm, isDigest bool) ([]byte, *models.Key, error) {
	key, err := s.enabledCmekFor(ctx, actor, id, ActionSign)
	if err != nil {
		return nil, nil, err
	}
	signature, err := s.deps.Crypto.Sign(ctx, id, data, algorithm, isDigest)
	return signature, key, err
}

func (s *Service) Verify(ctx context.Context, actor *auth.Identity, id uuid.UUID, data, signature []byte, algorithm kmsmodels.SigningAlgorithm, isDigest bool) (bool, *models.Key, error) {
	key, err := s.enabledCmekFor(ctx, actor, id, ActionVerify)
	if err != nil {
		return false, nil, err
	}
	valid, err := s.deps.Crypto.Verify(ctx, id, data, signature, algorithm, isDigest)
	return valid, key, err
}

// MacResult is the outcome of a MAC operation. Mac is set by GenerateMac and Valid by VerifyMac.
type MacResult struct {
	Key       *models.Key
	Algorithm string
	Mac       []byte
	Valid     bool
}

func (s *Service) GenerateMac(ctx context.Context, actor *auth.Identity, id uuid.UUID, data []byte) (*MacResult, error) {
	key, err := s.enabledCmekFor(ctx, actor, id, ActionGenerateMac)
	if err != nil {
		return nil, err
	}
	if key.KeyUsage != kmsmodels.KeyUsageGenerateVerifyMac {
		return nil, errutil.BadRequest("Key with ID '%s' is not intended for MAC generation", id)
	}
	mac, algorithm, err := s.deps.Crypto.GenerateMac(ctx, id, data)
	if err != nil {
		return nil, err
	}
	return &MacResult{Key: key, Algorithm: algorithm, Mac: mac}, nil
}

func (s *Service) VerifyMac(ctx context.Context, actor *auth.Identity, id uuid.UUID, data, mac []byte) (*MacResult, error) {
	key, err := s.enabledCmekFor(ctx, actor, id, ActionVerifyMac)
	if err != nil {
		return nil, err
	}
	if key.KeyUsage != kmsmodels.KeyUsageGenerateVerifyMac {
		return nil, errutil.BadRequest("Key with ID '%s' is not intended for MAC verification", id)
	}
	valid, algorithm, err := s.deps.Crypto.VerifyMac(ctx, id, data, mac)
	if err != nil {
		return nil, err
	}
	return &MacResult{Key: key, Algorithm: algorithm, Valid: valid}, nil
}

// kemKeyFor guards the ML-KEM operations. Unlike the other operations it checks the permission
// before the disabled flag, as the TS service does.
func (s *Service) kemKeyFor(ctx context.Context, actor *auth.Identity, id uuid.UUID, action Action) (*models.Key, error) {
	key, err := s.findCmek(ctx, actor, id, keyNotFound)
	if err != nil {
		return nil, err
	}
	if _, err := s.assertPermission(ctx, actor, key.ProjectID, action); err != nil {
		return nil, err
	}
	if key.IsDisabled {
		return nil, errKeyDisabled
	}
	if key.KeyUsage != kmsmodels.KeyUsageEncapsulateDecapsulate {
		return nil, errutil.BadRequest("Key with ID '%s' is not intended for key encapsulation", id)
	}
	return key, nil
}

// KemResult is the outcome of an ML-KEM operation; each operation sets the fields it produces.
type KemResult struct {
	Key          *models.Key
	Algorithm    string
	Ciphertext   []byte
	SharedSecret []byte
	WrappedKey   []byte
	Plaintext    []byte
}

func (s *Service) Encapsulate(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*KemResult, error) {
	key, err := s.kemKeyFor(ctx, actor, id, ActionEncapsulate)
	if err != nil {
		return nil, err
	}
	ciphertext, sharedSecret, algorithm, err := s.deps.Crypto.Encapsulate(ctx, id)
	if err != nil {
		return nil, err
	}
	return &KemResult{Key: key, Algorithm: algorithm, Ciphertext: ciphertext, SharedSecret: sharedSecret}, nil
}

func (s *Service) Decapsulate(ctx context.Context, actor *auth.Identity, id uuid.UUID, ciphertext []byte) (*KemResult, error) {
	key, err := s.kemKeyFor(ctx, actor, id, ActionDecapsulate)
	if err != nil {
		return nil, err
	}
	sharedSecret, algorithm, err := s.deps.Crypto.Decapsulate(ctx, id, ciphertext)
	if err != nil {
		return nil, err
	}
	return &KemResult{Key: key, Algorithm: algorithm, SharedSecret: sharedSecret}, nil
}

func (s *Service) WrapKey(ctx context.Context, actor *auth.Identity, id uuid.UUID, plaintext []byte) (*KemResult, error) {
	key, err := s.kemKeyFor(ctx, actor, id, ActionEncapsulate)
	if err != nil {
		return nil, err
	}
	wrapped, algorithm, err := s.deps.Crypto.WrapKey(ctx, id, plaintext)
	if err != nil {
		return nil, err
	}
	return &KemResult{Key: key, Algorithm: algorithm, WrappedKey: wrapped}, nil
}

func (s *Service) UnwrapKey(ctx context.Context, actor *auth.Identity, id uuid.UUID, wrappedKey []byte) (*KemResult, error) {
	key, err := s.kemKeyFor(ctx, actor, id, ActionDecapsulate)
	if err != nil {
		return nil, err
	}
	plaintext, algorithm, err := s.deps.Crypto.UnwrapKey(ctx, id, wrappedKey)
	if errors.Is(err, kmsmodels.ErrWrappedKeyInvalid) {
		return nil, errutil.BadRequest("The wrapped key could not be unwrapped with this key. Check that it was wrapped with this key and has not been modified.")
	}
	if err != nil {
		return nil, err
	}
	return &KemResult{Key: key, Algorithm: algorithm, Plaintext: plaintext}, nil
}
