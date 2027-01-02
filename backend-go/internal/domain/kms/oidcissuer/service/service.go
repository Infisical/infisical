// Package service is an organization's OIDC issuer: it signs short-lived tokens that let an app
// connection federate into a cloud provider, and publishes the discovery document and JWKS the
// provider verifies them with.
package service

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"sync/atomic"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/oidcissuer/models"
	"github.com/infisical/api/internal/platform/crypto/nanoid"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
)

const (
	rotationLockTTL = 30 * time.Second
	rotationMax     = 2 * time.Minute
)

// Keys is the part of KMS Core the issuer needs. Its keys are the organization's reserved RSA-4096
// sign-verify keys that belong to no project.
type Keys interface {
	// ListReservedSigningKeys returns the keys oldest first, read on the primary so a rotation
	// another request just finished is not missed.
	ListReservedSigningKeys(ctx context.Context, orgID uuid.UUID) ([]models.Key, error)
	GenerateSigningKey(ctx context.Context, orgID uuid.UUID, name string) (models.Key, error)
	DeleteKeys(ctx context.Context, ids []uuid.UUID) error
	// PublicKey returns the SPKI DER public key, or a 404 *errutil.Error for a deleted key.
	PublicKey(ctx context.Context, id uuid.UUID) ([]byte, error)
	// SignRS256 signs data with RSASSA-PKCS1-v1_5 over SHA-256.
	SignRS256(ctx context.Context, id uuid.UUID, data []byte) ([]byte, error)
}

// Cache holds each organization's JWKS so anonymous requests do not each decrypt every key.
type Cache interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
}

// RotationLock is a held key-rotation lock.
type RotationLock interface {
	Extend(ctx context.Context, ttl time.Duration) error
	Release(ctx context.Context) error
}

// Locks serializes key rotation per organization. It is a distributed lock rather than a database
// lock, so no database connection is held while RSA keys are generated.
type Locks interface {
	// AcquireRotationLock fails when the lock is held; with wait it retries for about ten seconds first.
	AcquireRotationLock(ctx context.Context, orgID uuid.UUID, ttl time.Duration, wait bool) (RotationLock, error)
}

// IssuedToken is the audit record of a signed token.
type IssuedToken struct {
	OrgID          uuid.UUID
	ProjectID      *string
	ConnectionID   string
	ConnectionName string
	Audience       string
}

type Audit interface {
	RecordTokenIssued(ctx context.Context, issued IssuedToken) error
}

type Deps struct {
	Keys  Keys
	Cache Cache
	Locks Locks
	Audit Audit
	// SiteURL is this instance's public URL; the issuer is unavailable without it.
	SiteURL string
	// Now defaults to time.Now.
	Now func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

func (s *Service) issuerURL(orgID uuid.UUID) (string, error) {
	if s.deps.SiteURL == "" {
		return "", errutil.BadRequest("The OIDC issuer is unavailable because SITE_URL is not set. Set it to this instance's public URL.")
	}
	return models.IssuerURL(strings.TrimSuffix(s.deps.SiteURL, "/"), orgID), nil
}

func (s *Service) listKeys(ctx context.Context, orgID uuid.UUID) ([]models.Key, error) {
	keys, err := s.deps.Keys.ListReservedSigningKeys(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return models.IssuerKeys(keys), nil
}

func (s *Service) publicJWK(ctx context.Context, keyID uuid.UUID) (models.JWK, error) {
	publicKey, err := s.deps.Keys.PublicKey(ctx, keyID)
	if err != nil {
		return models.JWK{}, err
	}
	jwk, err := models.NewJWK(publicKey)
	if err != nil {
		return models.JWK{}, errutil.InternalServer("%s", models.ErrNotRSA.Error()).WithErr(err)
	}
	return jwk, nil
}

func isNotFound(err error) bool {
	var apiErr *errutil.Error
	return errors.As(err, &apiErr) && apiErr.Status == http.StatusNotFound
}

func (s *Service) buildJWKS(ctx context.Context, keys []models.Key) (models.JWKS, error) {
	jwks := models.JWKS{Keys: make([]models.JWK, 0, len(keys))}
	for _, key := range keys {
		jwk, err := s.publicJWK(ctx, key.ID)
		// A concurrent rotation can delete the oldest key, which no longer signs.
		if isNotFound(err) {
			continue
		}
		if err != nil {
			return models.JWKS{}, err
		}
		jwks.Keys = append(jwks.Keys, jwk)
	}
	return jwks, nil
}

func (s *Service) cacheJWKS(ctx context.Context, orgID uuid.UUID, jwks models.JWKS) error {
	encoded, err := json.Marshal(jwks)
	if err != nil {
		return errutil.InternalServer("Failed to encode the OIDC issuer JWKS").WithErr(err)
	}
	return s.deps.Cache.SetItemWithExpiry(ctx, keystore.PrefixOidcIssuerJwks(orgID.String()), keystore.TTLOidcIssuerJwks, string(encoded))
}

// rotateKeys applies the rotation plan under the organization's rotation lock. It reports false,
// having written nothing more, when the lock is held elsewhere or was lost part-way.
func (s *Service) rotateKeys(ctx context.Context, orgID uuid.UUID, waitForLock bool) ([]models.Key, bool, error) {
	lock, err := s.deps.Locks.AcquireRotationLock(ctx, orgID, rotationLockTTL, waitForLock)
	if err != nil || lock == nil {
		return nil, false, nil //nolint:nilerr // a held lock means another request is rotating
	}

	// Generating keys can outlast the lock: renew it for up to rotationMax and write nothing once it is lost.
	var lockLost atomic.Bool
	stopRenewal := make(chan struct{})
	var renewal sync.WaitGroup
	renewal.Add(1)
	go func() {
		defer renewal.Done()
		deadline := time.Now().Add(rotationMax)
		ticker := time.NewTicker(rotationLockTTL / 3)
		defer ticker.Stop()
		for {
			select {
			case <-stopRenewal:
				return
			case <-ticker.C:
				if time.Now().After(deadline) || lock.Extend(ctx, rotationLockTTL) != nil {
					lockLost.Store(true)
					return
				}
			}
		}
	}()
	defer func() {
		close(stopRenewal)
		renewal.Wait()
		if err := lock.Release(context.WithoutCancel(ctx)); err != nil {
			s.logger.WarnContext(ctx, "oidc-issuer: failed to release the key rotation lock", slog.Any("error", err))
		}
	}()

	keys, err := s.listKeys(ctx, orgID)
	if err != nil {
		return nil, false, err
	}
	plan := models.PlanRotation(keys, s.deps.Now())

	// Sequential, so createdAt orders the new keys.
	for created := 0; created < plan.KeysToCreate && !lockLost.Load(); created++ {
		key, err := s.deps.Keys.GenerateSigningKey(ctx, orgID, models.KeyNamePrefix+strings.ToLower(nanoid.AlphaNumeric(8)))
		if err != nil {
			return nil, false, err
		}
		keys = append(keys, key)
	}
	if lockLost.Load() {
		return nil, false, nil
	}

	if len(plan.KeysToDelete) > 0 {
		if err := s.deps.Keys.DeleteKeys(ctx, plan.KeysToDelete); err != nil {
			return nil, false, err
		}
	}
	active := keys[len(plan.KeysToDelete):]
	if plan.KeysToCreate > 0 {
		jwks, err := s.buildJWKS(ctx, active)
		if err != nil {
			return nil, false, err
		}
		if err := s.cacheJWKS(ctx, orgID, jwks); err != nil {
			return nil, false, err
		}
	}
	return active, true, nil
}

func (s *Service) signingKey(ctx context.Context, orgID uuid.UUID) (models.Key, error) {
	keys, err := s.listKeys(ctx, orgID)
	if err != nil {
		return models.Key{}, err
	}
	if models.PlanRotation(keys, s.deps.Now()).KeysToCreate > 0 {
		// Only an organization with no signing key waits; otherwise another request is rotating and
		// the current key still works.
		_, canSign := models.SigningKey(keys)
		rotated, ok, err := s.rotateKeys(ctx, orgID, !canSign)
		if err != nil {
			return models.Key{}, err
		}
		if ok {
			keys = rotated
		}
	}
	signing, canSign := models.SigningKey(keys)
	if !canSign {
		return models.Key{}, errutil.InternalServer("Timed out creating the OIDC issuer signing keys for organization '%s'. Try again.", orgID)
	}
	return signing, nil
}

// Connection is the app connection a token is signed for. Taking the connection rather than a
// subject means a caller can only ever sign for a real connection.
type Connection struct {
	ID        string
	Name      string
	OrgID     uuid.UUID
	ProjectID *string
}

type SignTokenInput struct {
	Connection Connection
	Audience   string
	// TTL defaults to five minutes and is capped at one hour.
	TTL *time.Duration
}

// SignToken issues a token for the connection, creating or rotating the organization's keys first
// when they are due.
func (s *Service) SignToken(ctx context.Context, in SignTokenInput) (string, error) {
	orgID := in.Connection.OrgID
	issuer, err := s.issuerURL(orgID)
	if err != nil {
		return "", err
	}
	signing, err := s.signingKey(ctx, orgID)
	if err != nil {
		return "", err
	}
	jwk, err := s.publicJWK(ctx, signing.ID)
	if err != nil {
		return "", err
	}

	issuedAt := s.deps.Now().Unix()
	claims := models.Claims{
		Issuer: issuer, Subject: models.AppConnectionSubject(in.Connection.ID), Audience: in.Audience,
		IssuedAt: issuedAt, NotBefore: issuedAt, ExpiresAt: issuedAt + int64(models.TokenTTL(in.TTL)/time.Second),
		ID: uuid.NewString(),
	}
	if in.Connection.ProjectID != nil {
		claims.ProjectID = *in.Connection.ProjectID
	}
	token, err := models.SignJWT(jwk.Kid, claims, func(signingInput []byte) ([]byte, error) {
		return s.deps.Keys.SignRS256(ctx, signing.ID, signingInput)
	})
	if err != nil {
		return "", err
	}

	err = s.deps.Audit.RecordTokenIssued(ctx, IssuedToken{
		OrgID: orgID, ProjectID: in.Connection.ProjectID,
		ConnectionID: in.Connection.ID, ConnectionName: in.Connection.Name, Audience: in.Audience,
	})
	if err != nil {
		return "", err
	}
	return token, nil
}

// DiscoveryDocument is the OpenID Connect discovery document of an organization's issuer.
type DiscoveryDocument struct {
	Issuer            string
	JWKSURI           string
	ResponseTypes     []string
	SubjectTypes      []string
	SigningAlgorithms []string
	Scopes            []string
	Claims            []string
}

func (s *Service) DiscoveryDocument(orgID uuid.UUID) (*DiscoveryDocument, error) {
	issuer, err := s.issuerURL(orgID)
	if err != nil {
		return nil, err
	}
	return &DiscoveryDocument{
		Issuer: issuer, JWKSURI: issuer + "/.well-known/jwks.json",
		ResponseTypes: []string{"id_token"}, SubjectTypes: []string{"public"},
		SigningAlgorithms: []string{models.SigningAlgorithm}, Scopes: []string{"openid"},
		Claims: models.ClaimsSupported,
	}, nil
}

// JWKS returns the organization's published keys. A stale cached set is safe: keys are published a
// signing period before they sign.
func (s *Service) JWKS(ctx context.Context, orgID uuid.UUID) (*models.JWKS, error) {
	cached, err := s.deps.Cache.GetItem(ctx, keystore.PrefixOidcIssuerJwks(orgID.String()))
	if err != nil {
		return nil, err
	}
	if cached != "" {
		var jwks models.JWKS
		if err := json.Unmarshal([]byte(cached), &jwks); err != nil {
			return nil, errutil.InternalServer("Failed to decode the cached OIDC issuer JWKS").WithErr(err)
		}
		return &jwks, nil
	}

	keys, err := s.listKeys(ctx, orgID)
	if err != nil {
		return nil, err
	}
	jwks, err := s.buildJWKS(ctx, keys)
	if err != nil {
		return nil, err
	}
	// An empty set is never cached, or the first token signed for the organization would be checked against it.
	if len(jwks.Keys) > 0 {
		if err := s.cacheJWKS(ctx, orgID, jwks); err != nil {
			return nil, err
		}
	}
	return &jwks, nil
}
