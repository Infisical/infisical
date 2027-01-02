// Package service holds the customer-managed key use cases behind /api/v1/kms. Every use case checks
// the actor's KMS project permission in the order the TS cmek-service does, then delegates the key
// work to KMS Core.
package service

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/cmek/models"
	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

// Action is a permission action on the project subject "cmek".
type Action string

const (
	ActionRead             Action = "read"
	ActionCreate           Action = "create"
	ActionEdit             Action = "edit"
	ActionDelete           Action = "delete"
	ActionEncrypt          Action = "encrypt"
	ActionDecrypt          Action = "decrypt"
	ActionSign             Action = "sign"
	ActionVerify           Action = "verify"
	ActionGenerateMac      Action = "generate-mac"
	ActionVerifyMac        Action = "verify-mac"
	ActionEncapsulate      Action = "encapsulate"
	ActionDecapsulate      Action = "decapsulate"
	ActionRotate           Action = "rotate"
	ActionExportPrivateKey Action = "export-private-key"
	ActionPublishPublicKey Action = "publish-public-key"
)

const permissionSubject = "cmek"

// Ability answers what the actor may do with the customer-managed keys of one project.
type Ability interface {
	Can(action Action) bool
}

// Permission resolves the actor's permission in a KMS project. It refuses a project of another
// type, another organization's project and a non-member.
type Permission interface {
	KmsPermission(ctx context.Context, actor *auth.Identity, projectID string) (Ability, error)
}

// ErrKeyNameTaken is what KeyWriter returns when the project already has a key with that name.
var ErrKeyNameTaken = errors.New("cmek: key name already exists in the project")

// NewKey describes a key to generate or, with Material set, to import.
type NewKey struct {
	OrgID                uuid.UUID
	ProjectID            string
	Name                 string
	Description          *string
	KeyUsage             kmsmodels.KeyUsage
	Algorithm            string
	IsExportable         bool
	HasDeleteProtection  bool
	IsPublicKeyPublished bool
	Material             []byte
}

// KeyChanges are the attributes to change; nil fields stay as they are.
type KeyChanges struct {
	Name                 *string
	Description          *string
	IsDisabled           *bool
	HasDeleteProtection  *bool
	IsPublicKeyPublished *bool
}

// ListQuery pages a project's keys by name.
type ListQuery struct {
	ProjectID  string
	Offset     int
	Limit      int
	Descending bool
	Search     string
}

// KeyReader looks KMS keys up. Lookups return nil when the key does not exist.
type KeyReader interface {
	Find(ctx context.Context, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error)
	FindPublished(ctx context.Context, id uuid.UUID) (*kmsmodels.KmsKeyDetails, error)
	FindByName(ctx context.Context, projectID, name string) (*kmsmodels.KmsKeyDetails, error)
	FindNonReserved(ctx context.Context, ids []uuid.UUID) ([]*kmsmodels.KmsKeyDetails, error)
	ListProjectKeys(ctx context.Context, query ListQuery) ([]*kmsmodels.KmsKeyDetails, int, error)
}

// KeyWriter changes KMS keys. Generate, Import and Update return ErrKeyNameTaken for a duplicate name.
type KeyWriter interface {
	Generate(ctx context.Context, key NewKey) (*kmsmodels.KmsKeyDetails, error)
	Import(ctx context.Context, key NewKey) (*kmsmodels.KmsKeyDetails, error)
	Update(ctx context.Context, id uuid.UUID, changes KeyChanges) (*kmsmodels.KmsKeyDetails, error)
	// Rotate returns the new version.
	Rotate(ctx context.Context, id uuid.UUID) (int, error)
	// Delete reports false, and deletes nothing, when the key has delete protection.
	Delete(ctx context.Context, id uuid.UUID) (bool, error)
}

// KeyCrypto runs the cryptographic operations of a key.
type KeyCrypto interface {
	Encrypt(ctx context.Context, id uuid.UUID, plaintext []byte) ([]byte, error)
	// Decrypt fails with kmsmodels.ErrCiphertextUndecryptable when no key version opens the ciphertext.
	Decrypt(ctx context.Context, id uuid.UUID, ciphertext []byte) ([]byte, error)
	PublicKey(ctx context.Context, id uuid.UUID) ([]byte, error)
	KeyMaterial(ctx context.Context, id uuid.UUID) ([]byte, error)
	Sign(ctx context.Context, id uuid.UUID, data []byte, algorithm kmsmodels.SigningAlgorithm, isDigest bool) ([]byte, error)
	Verify(ctx context.Context, id uuid.UUID, data, signature []byte, algorithm kmsmodels.SigningAlgorithm, isDigest bool) (bool, error)
	GenerateMac(ctx context.Context, id uuid.UUID, data []byte) (mac []byte, algorithm string, err error)
	VerifyMac(ctx context.Context, id uuid.UUID, data, mac []byte) (valid bool, algorithm string, err error)
	Encapsulate(ctx context.Context, id uuid.UUID) (ciphertext, sharedSecret []byte, algorithm string, err error)
	Decapsulate(ctx context.Context, id uuid.UUID, ciphertext []byte) (sharedSecret []byte, algorithm string, err error)
	WrapKey(ctx context.Context, id uuid.UUID, plaintext []byte) (wrappedKey []byte, algorithm string, err error)
	// UnwrapKey fails with kmsmodels.ErrWrappedKeyInvalid when the wrapped key was not made for this key.
	UnwrapKey(ctx context.Context, id uuid.UUID, wrappedKey []byte) (plaintext []byte, algorithm string, err error)
}

// Plan answers what the organization's license includes.
type Plan interface {
	HasKmsPqc(ctx context.Context, orgID uuid.UUID) (bool, error)
}

// JWKSCache caches a key's published JWKS so anonymous fetches do not each decrypt the key.
type JWKSCache interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
	DeleteItem(ctx context.Context, key string) (int64, error)
}

type Deps struct {
	Reader     KeyReader
	Writer     KeyWriter
	Crypto     KeyCrypto
	Permission Permission
	Plan       Plan
	JWKSCache  JWKSCache
	// JWKSCacheKey names the cache entry of a key's JWKS and JWKSCacheTTL bounds how long an unpublished key stays served.
	JWKSCacheKey func(keyID string) string
	JWKSCacheTTL time.Duration
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: deps}
}

const pqcUnlicensedMessage = "Your license does not include PQC algorithms. Please upgrade to the Enterprise plan to use a PQC algorithm."

func assertCan(ability Ability, action Action) error {
	if !ability.Can(action) {
		return errutil.PermissionDenied(string(action), permissionSubject, nil)
	}
	return nil
}

func (s *Service) assertPermission(ctx context.Context, actor *auth.Identity, projectID string, action Action) (Ability, error) {
	ability, err := s.deps.Permission.KmsPermission(ctx, actor, projectID)
	if err != nil {
		return nil, err
	}
	return ability, assertCan(ability, action)
}

// A public key is not secret, and verifying outside Infisical needs it, so anyone who may sign or verify with the
// key can read it and its signing algorithms without being able to list or look up the project's keys.
func assertCanReadPublicKeyInfo(ability Ability, usage kmsmodels.KeyUsage) error {
	allowed := []Action{ActionRead, ActionSign, ActionVerify}
	if usage == kmsmodels.KeyUsageEncapsulateDecapsulate {
		allowed = []Action{ActionRead, ActionEncapsulate, ActionDecapsulate}
	}
	for _, action := range allowed {
		if ability.Can(action) {
			return nil
		}
	}
	return assertCan(ability, ActionRead)
}

func assertCanPublish(name string, usage kmsmodels.KeyUsage, algorithm string) error {
	if !models.CanPublishPublicKey(usage, algorithm) {
		return errutil.BadRequest("Key '%s' can't publish its public key. Only sign-verify keys using RSA, ECC or ED25519 can be published.", name)
	}
	return nil
}

func keyNotFound(id uuid.UUID) error { return errutil.NotFound(`Key with ID "%s" not found`, id) }

// keyNotFoundUnquoted is the message of the update, rotate and delete use cases, which the TS service words differently.
func keyNotFoundUnquoted(id uuid.UUID) error { return errutil.NotFound("Key with ID %s not found", id) }

var (
	errNotCustomerManaged = errutil.BadRequest("Key is not customer managed")
	errKeyDisabled        = errutil.BadRequest("Key is disabled")
)

// findCmek loads a customer-managed key of the actor's organization.
func (s *Service) findCmek(ctx context.Context, actor *auth.Identity, id uuid.UUID, notFound func(uuid.UUID) error) (*models.Key, error) {
	details, err := s.deps.Reader.Find(ctx, id)
	if err != nil {
		return nil, err
	}
	if details == nil || details.IsReserved || details.IsExternal || details.OrgID != actor.OrgID {
		return nil, notFound(id)
	}
	key := models.FromKmsKey(details)
	if key == nil {
		return nil, errNotCustomerManaged
	}
	return key, nil
}

// enabledCmekFor loads an enabled key and checks one action on it, the guard most key operations share.
func (s *Service) enabledCmekFor(ctx context.Context, actor *auth.Identity, id uuid.UUID, action Action) (*models.Key, error) {
	key, err := s.findCmek(ctx, actor, id, keyNotFound)
	if err != nil {
		return nil, err
	}
	if key.IsDisabled {
		return nil, errKeyDisabled
	}
	if _, err := s.assertPermission(ctx, actor, key.ProjectID, action); err != nil {
		return nil, err
	}
	return key, nil
}

// The cache expires within a minute anyway, so a failed clear must not fail a change that already committed.
func (s *Service) clearCachedJWKS(ctx context.Context, id uuid.UUID) {
	if _, err := s.deps.JWKSCache.DeleteItem(ctx, s.deps.JWKSCacheKey(id.String())); err != nil {
		s.logger.WarnContext(ctx, "Failed to clear the cached public JWKS for KMS key", "keyId", id, "error", err)
	}
}

type CreateInput struct {
	ProjectID            string
	Name                 string
	Description          *string
	KeyUsage             kmsmodels.KeyUsage
	Algorithm            string
	IsExportable         bool
	HasDeleteProtection  bool
	IsPublicKeyPublished bool
}

func (s *Service) Create(ctx context.Context, actor *auth.Identity, input CreateInput) (*models.Key, error) {
	ability, err := s.assertPermission(ctx, actor, input.ProjectID, ActionCreate)
	if err != nil {
		return nil, err
	}
	if input.IsPublicKeyPublished {
		if err := assertCan(ability, ActionPublishPublicKey); err != nil {
			return nil, err
		}
		if err := assertCanPublish(input.Name, input.KeyUsage, input.Algorithm); err != nil {
			return nil, err
		}
	}
	if models.IsPQCAlgorithm(input.Algorithm) {
		licensed, err := s.deps.Plan.HasKmsPqc(ctx, actor.OrgID)
		if err != nil {
			return nil, err
		}
		if !licensed {
			return nil, errutil.BadRequest(pqcUnlicensedMessage)
		}
	}
	details, err := s.deps.Writer.Generate(ctx, NewKey{
		OrgID: actor.OrgID, ProjectID: input.ProjectID, Name: input.Name, Description: input.Description,
		KeyUsage: input.KeyUsage, Algorithm: input.Algorithm, IsExportable: input.IsExportable,
		HasDeleteProtection: input.HasDeleteProtection, IsPublicKeyPublished: input.IsPublicKeyPublished,
	})
	if errors.Is(err, ErrKeyNameTaken) {
		return nil, errutil.BadRequest(`A KMS key with the name "%s" already exists for the project with ID "%s"`, input.Name, input.ProjectID)
	}
	if err != nil {
		return nil, err
	}
	return models.FromKmsKey(details), nil
}

func (s *Service) Update(ctx context.Context, actor *auth.Identity, id uuid.UUID, changes KeyChanges) (*models.Key, error) {
	key, err := s.findCmek(ctx, actor, id, keyNotFoundUnquoted)
	if err != nil {
		return nil, err
	}
	ability, err := s.assertPermission(ctx, actor, key.ProjectID, ActionEdit)
	if err != nil {
		return nil, err
	}
	if changes.IsPublicKeyPublished != nil {
		if err := assertCan(ability, ActionPublishPublicKey); err != nil {
			return nil, err
		}
		if *changes.IsPublicKeyPublished {
			if err := assertCanPublish(key.Name, key.KeyUsage, key.Algorithm); err != nil {
				return nil, err
			}
		}
	}
	details, err := s.deps.Writer.Update(ctx, id, changes)
	if errors.Is(err, ErrKeyNameTaken) {
		name := ""
		if changes.Name != nil {
			name = *changes.Name
		}
		return nil, errutil.BadRequest(`A KMS key with the name "%s" already exists for the project with ID "%s"`, name, key.ProjectID)
	}
	if err != nil {
		return nil, err
	}
	s.clearCachedJWKS(ctx, id)
	return models.FromKmsKey(details), nil
}

// Rotate gives the key new material; earlier versions keep decrypting what they encrypted.
func (s *Service) Rotate(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Key, error) {
	key, err := s.findCmek(ctx, actor, id, keyNotFoundUnquoted)
	if err != nil {
		return nil, err
	}
	if key.IsDisabled {
		return nil, errKeyDisabled
	}
	if _, err := s.assertPermission(ctx, actor, key.ProjectID, ActionRotate); err != nil {
		return nil, err
	}
	version, err := s.deps.Writer.Rotate(ctx, id)
	if err != nil {
		return nil, err
	}
	key.Version = version
	return key, nil
}

func (s *Service) Delete(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Key, error) {
	key, err := s.findCmek(ctx, actor, id, keyNotFoundUnquoted)
	if err != nil {
		return nil, err
	}
	if _, err := s.assertPermission(ctx, actor, key.ProjectID, ActionDelete); err != nil {
		return nil, err
	}
	deleted, err := s.deps.Writer.Delete(ctx, id)
	if err != nil {
		return nil, err
	}
	if !deleted {
		return nil, errutil.BadRequest("Key with ID %s has delete protection enabled. Disable delete protection on the key before deleting it.", id)
	}
	s.clearCachedJWKS(ctx, id)
	return key, nil
}

func (s *Service) List(ctx context.Context, actor *auth.Identity, query ListQuery) ([]*models.Key, int, error) {
	if _, err := s.assertPermission(ctx, actor, query.ProjectID, ActionRead); err != nil {
		return nil, 0, err
	}
	details, total, err := s.deps.Reader.ListProjectKeys(ctx, query)
	if err != nil {
		return nil, 0, err
	}
	keys := make([]*models.Key, 0, len(details))
	for _, d := range details {
		if key := models.FromKmsKey(d); key != nil {
			keys = append(keys, key)
		}
	}
	return keys, total, nil
}

func (s *Service) Get(ctx context.Context, actor *auth.Identity, id uuid.UUID) (*models.Key, error) {
	key, err := s.findCmek(ctx, actor, id, keyNotFound)
	if err != nil {
		return nil, err
	}
	if _, err := s.assertPermission(ctx, actor, key.ProjectID, ActionRead); err != nil {
		return nil, err
	}
	return key, nil
}

func (s *Service) GetByName(ctx context.Context, actor *auth.Identity, projectID, name string) (*models.Key, error) {
	details, err := s.deps.Reader.FindByName(ctx, projectID, name)
	if err != nil {
		return nil, err
	}
	key := models.FromKmsKey(details)
	if key == nil || key.OrgID != actor.OrgID {
		return nil, errutil.NotFound(`Key with name "%s" not found for project with ID "%s"`, name, projectID)
	}
	if _, err := s.assertPermission(ctx, actor, key.ProjectID, ActionRead); err != nil {
		return nil, err
	}
	return key, nil
}

// PublicJWKS serves a published key's public key without authentication. Unpublished, disabled and
// missing keys all read as missing, so outsiders cannot tell them apart.
func (s *Service) PublicJWKS(ctx context.Context, id uuid.UUID) (*models.JWKS, error) {
	cacheKey := s.deps.JWKSCacheKey(id.String())
	cached, err := s.deps.JWKSCache.GetItem(ctx, cacheKey)
	if err != nil {
		return nil, err
	}
	if cached != "" {
		var jwks models.JWKS
		if err := json.Unmarshal([]byte(cached), &jwks); err != nil {
			return nil, errutil.InternalServer("Failed to read the cached JWKS").WithErrf("cmek.PublicJWKS(keyId=%s): %w", id, err)
		}
		return &jwks, nil
	}
	details, err := s.deps.Reader.FindPublished(ctx, id)
	if err != nil {
		return nil, err
	}
	key := models.FromKmsKey(details)
	if key == nil || key.IsDisabled || !key.CanPublishPublicKey() {
		return nil, errutil.NotFound("KMS key with ID '%s' not found", id)
	}
	publicKey, err := s.deps.Crypto.PublicKey(ctx, id)
	if err != nil {
		return nil, err
	}
	jwk, err := models.NewPublicJWK(publicKey, key.Algorithm, *key.JWKKeyID())
	if err != nil {
		return nil, err
	}
	jwks := &models.JWKS{Keys: []models.PublicJWK{*jwk}}
	raw, err := json.Marshal(jwks)
	if err != nil {
		return nil, errutil.InternalServer("Failed to build the JWKS").WithErrf("cmek.PublicJWKS(keyId=%s): %w", id, err)
	}
	if err := s.deps.JWKSCache.SetItemWithExpiry(ctx, cacheKey, s.deps.JWKSCacheTTL, string(raw)); err != nil {
		return nil, err
	}
	return jwks, nil
}
