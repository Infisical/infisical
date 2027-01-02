package service

import (
	"context"
	"errors"
	"log/slog"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const (
	unknownTokenMessage = "Cannot renew revoked or unknown access token"

	tokenPruneBatchSize         = 5000
	tokenPrunePause             = 500 * time.Millisecond
	revocationPruneBatchSize    = 10000
	revocationPrunePause        = 10 * time.Millisecond
	pruneMaxConsecutiveFailures = 3
)

// AccessTokenConfig is the instance configuration access tokens depend on.
type AccessTokenConfig struct {
	AuthSecret string
	// MaxTokenAgeSeconds is the longest any single JWT lives (MAX_MACHINE_IDENTITY_TOKEN_AGE).
	MaxTokenAgeSeconds int64
	// LegacyExpirationEnforcedAt is when JWTs signed without an exp started to age out.
	LegacyExpirationEnforcedAt time.Time
}

// AccessTokenDeps are the dependencies of AccessTokens.
type AccessTokenDeps struct {
	Config          AccessTokenConfig
	AccessTokens    store.AccessTokenStore
	Revocations     store.RevocationStore
	Tx              Tx
	RevocationCache *store.RevocationCache
	TokenUses       *store.TokenUsesCache
	TrustedIPs      *store.TrustedIPCache
	Memberships     Memberships
	Organizations   Organizations
	Now             func() time.Time
}

// AccessTokens issues, renews and revokes identity access tokens. Validation on
// the request path lives in internal/platform/auth/apiauth.
type AccessTokens struct {
	logger *slog.Logger
	deps   AccessTokenDeps
}

func NewAccessTokens(logger *slog.Logger, deps AccessTokenDeps) *AccessTokens {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &AccessTokens{logger: logger, deps: deps}
}

// IssueInput is a token to issue for an identity that has been authenticated.
type IssueInput struct {
	IdentityID   string
	IdentityName string
	AuthMethod   auth.IdentityAuthMethod
	OrgID        string
	RootOrgID    string
	ParentOrgID  string
	// SubOrganizationID is set when the token is scoped to a sub-organization.
	SubOrganizationID *string
	Policy            models.AccessTokenPolicy
	IdentityAuth      models.IdentityAuthDetails
	// Cnf binds the token to a client certificate (TLS Cert Auth).
	Cnf map[string]string
	// ClientSecretID is the Universal Auth client secret the identity logged in with.
	ClientSecretID *string
}

// IssuedToken is a signed JWT and the token it represents.
type IssuedToken struct {
	AccessToken string
	Token       *models.AccessToken
	// TTL is the lifetime of the JWT in seconds.
	TTL int64
}

func (s *AccessTokens) plan(in IssueInput, name *string) (*models.AccessToken, models.AccessTokenClaims, int64) {
	now := s.deps.Now()
	requestedTTL, requestedMaxTTL := in.Policy.RequestedTTLs()
	ttl := models.CappedTTL(requestedTTL, requestedMaxTTL, now.Unix(), now.Unix(), s.deps.Config.MaxTokenAgeSeconds)
	token := models.IssueAccessToken(models.IssueAccessTokenInput{
		IdentityID: in.IdentityID, AuthMethod: in.AuthMethod, SubOrganizationID: in.SubOrganizationID,
		TTL: ttl, MaxTTL: requestedMaxTTL, NumUsesLimit: in.Policy.NumUsesLimit(), Period: in.Policy.Period(),
		Name: name, ClientSecretID: in.ClientSecretID,
	}, now)
	claims := models.NewAccessTokenClaims(models.ClaimsForIssue{
		Token: token, Policy: in.Policy, IdentityName: in.IdentityName, OrgID: in.OrgID, RootOrgID: in.RootOrgID,
		ParentOrgID: in.ParentOrgID, IdentityAuth: in.IdentityAuth, Cnf: in.Cnf,
	})
	return token, claims, ttl
}

// Issue signs a token without writing a row: everything a later request needs is in the JWT.
func (s *AccessTokens) Issue(ctx context.Context, in IssueInput) (*IssuedToken, error) {
	token, claims, ttl := s.plan(in, nil)
	signed, err := s.sign(claims, ttl)
	if err != nil {
		return nil, err
	}
	if token.NumUsesLimit() > 0 {
		if err := s.deps.TokenUses.SetRemaining(ctx, token.IdentityID(), token.ID(), token.NumUsesLimit(), models.UsesCounterTTL(ttl)); err != nil {
			return nil, errutil.InternalServer("Failed to issue access token").WithErrf("accesstoken.Issue: seed uses counter: %w", err)
		}
	}
	return &IssuedToken{AccessToken: signed, Token: token, TTL: ttl}, nil
}

// IssuePersisted signs a named token and writes its row with st, the caller's
// transaction. It writes no uses counter, so a rolled back token leaves nothing
// in Redis; the first use seeds the counter from the JWT.
func (s *AccessTokens) IssuePersisted(ctx context.Context, st Stores, in IssueInput, name *string) (*IssuedToken, error) {
	token, claims, ttl := s.plan(in, name)
	if err := st.AccessTokens.Insert(ctx, token); err != nil {
		return nil, err
	}
	signed, err := s.sign(claims, ttl)
	if err != nil {
		return nil, err
	}
	return &IssuedToken{AccessToken: signed, Token: token, TTL: ttl}, nil
}

type signedClaims struct {
	models.AccessTokenJWTPayload
}

func (signedClaims) GetExpirationTime() (*jwt.NumericDate, error) { return nil, nil } //nolint:nilnil // jwt.Claims contract
func (signedClaims) GetIssuedAt() (*jwt.NumericDate, error)       { return nil, nil } //nolint:nilnil // jwt.Claims contract
func (signedClaims) GetNotBefore() (*jwt.NumericDate, error)      { return nil, nil } //nolint:nilnil // jwt.Claims contract
func (signedClaims) GetIssuer() (string, error)                   { return "", nil }
func (signedClaims) GetSubject() (string, error)                  { return "", nil }
func (signedClaims) GetAudience() (jwt.ClaimStrings, error)       { return nil, nil }

func (s *AccessTokens) sign(claims models.AccessTokenClaims, ttlSeconds int64) (string, error) {
	payload := claims.JWTPayload()
	iat := s.deps.Now().Unix()
	exp := iat + ttlSeconds
	payload.ID, payload.IssuedAt, payload.ExpiresAt = claims.IdentityAccessTokenID(), &iat, &exp
	signed, err := jwt.NewWithClaims(jwt.SigningMethodHS256, signedClaims{payload}).SignedString([]byte(s.deps.Config.AuthSecret))
	if err != nil {
		return "", errutil.InternalServer("Failed to sign access token").WithErrf("accesstoken.sign: %w", err)
	}
	return signed, nil
}

// verify checks the signature and expiry and returns the claims of an identity access token.
func (s *AccessTokens) verify(accessToken string) (*models.AccessTokenJWTPayload, error) {
	var claims signedClaims
	_, err := jwt.NewParser(jwt.WithValidMethods([]string{"HS256", "HS384", "HS512"}), jwt.WithoutClaimsValidation()).
		ParseWithClaims(accessToken, &claims, func(*jwt.Token) (any, error) { return []byte(s.deps.Config.AuthSecret), nil })
	if err != nil {
		return nil, tokenError(err)
	}
	if claims.ExpiresAt != nil && s.deps.Now().Unix() >= *claims.ExpiresAt {
		return nil, tokenError(jwt.ErrTokenExpired)
	}
	if err := claims.AssertIdentityAccessToken(); err != nil {
		return nil, err
	}
	return &claims.AccessTokenJWTPayload, nil
}

// tokenError is the 403 TokenError the API sends for a JWT that fails verification.
func tokenError(err error) error {
	message := "invalid token"
	switch {
	case errors.Is(err, jwt.ErrTokenExpired):
		message = "jwt expired"
	case errors.Is(err, jwt.ErrTokenSignatureInvalid) && !errors.Is(err, jwt.ErrTokenUnverifiable):
		message = "invalid signature"
	case errors.Is(err, jwt.ErrTokenUnverifiable):
		message = "invalid algorithm"
	case errors.Is(err, jwt.ErrTokenMalformed):
		message = "jwt malformed"
	}
	return errutil.Forbidden("%s", message).WithName("TokenError").WithErr(err)
}

// RenewedToken is the result of a renewal.
type RenewedToken struct {
	AccessToken string
	ExpiresIn   int64
	MaxTTL      int64
}

// Renew signs a new JWT for the same token id, within the token's max TTL.
func (s *AccessTokens) Renew(ctx context.Context, accessToken, clientCertificate string) (*RenewedToken, error) {
	payload, err := s.verify(accessToken)
	if err != nil {
		return nil, err
	}
	if err := payload.AssertCoreClaims(); err != nil {
		return nil, err
	}
	if err := models.AssertCertificateBinding(payload.Cnf, clientCertificate, models.DenyPrefixRenew); err != nil {
		return nil, err
	}
	now := s.deps.Now()
	cfg := s.deps.Config
	if err := models.AssertWithinLegacyMaxAge(payload.ExpiresAt, cfg.LegacyExpirationEnforcedAt, cfg.MaxTokenAgeSeconds, now); err != nil {
		return nil, err
	}
	claims, err := s.resolveClaims(ctx, payload)
	if err != nil {
		return nil, err
	}
	if err := s.assertNotRevoked(ctx, claims.RevocationCheck(), models.DenyPrefixRenew); err != nil {
		return nil, err
	}
	remaining, err := s.deps.TokenUses.FindRemaining(ctx, claims.IdentityID(), claims.TokenID())
	if err != nil {
		return nil, errutil.InternalServer("Failed to renew access token").WithErrf("accesstoken.Renew: read uses counter: %w", err)
	}
	if remaining != nil && *remaining <= 0 {
		return nil, errutil.Unauthorized("Cannot renew exhausted access token")
	}
	ttl := claims.TTLAt(now.Unix(), cfg.MaxTokenAgeSeconds)
	if ttl <= 0 {
		return nil, errutil.Unauthorized("Cannot renew: identity access token has reached its max TTL")
	}
	// A usage-limited token whose counter is gone and whose JWT is past its exp cannot be told from a used-up one.
	if claims.HasUsesLimit() && remaining == nil && claims.IsExpired(now.Unix()) {
		return nil, tokenError(jwt.ErrTokenExpired)
	}
	signed, err := s.sign(claims, ttl)
	if err != nil {
		return nil, err
	}
	if claims.HasUsesLimit() {
		uses := claims.NumUsesLimit()
		if remaining != nil {
			uses = max(0, *remaining)
		}
		if err := s.deps.TokenUses.SetRemaining(ctx, claims.IdentityID(), claims.TokenID(), uses, models.UsesCounterTTL(ttl)); err != nil {
			return nil, errutil.InternalServer("Failed to renew access token").WithErrf("accesstoken.Renew: write uses counter: %w", err)
		}
	}
	return &RenewedToken{AccessToken: signed, ExpiresIn: ttl, MaxTTL: claims.MaxTTL()}, nil
}

// RevokedToken identifies a token its holder revoked.
type RevokedToken struct {
	ID         string
	IdentityID string
}

// Revoke refuses the presented token from now on.
func (s *AccessTokens) Revoke(ctx context.Context, accessToken string) (*RevokedToken, error) {
	payload, err := s.verify(accessToken)
	if err != nil {
		return nil, err
	}
	if err := payload.AssertCoreClaims(); err != nil {
		return nil, err
	}
	claims, err := s.resolveClaims(ctx, payload)
	if err != nil {
		return nil, err
	}
	now := s.deps.Now()
	marker := models.NewTokenRevocation(claims.TokenID(), claims.IdentityID(), claims.RevocationMarkerExpiry(s.deps.Config.MaxTokenAgeSeconds, now.Unix()), now)
	if err := s.deps.Revocations.Insert(ctx, marker); err != nil {
		return nil, err
	}
	s.BumpRevocationVersion(ctx, claims.IdentityID())
	return &RevokedToken{ID: claims.IdentityAccessTokenID(), IdentityID: claims.IdentityID()}, nil
}

// RevokeToken refuses one token by id until expiresAt, the latest expiry of any JWT of it.
func (s *AccessTokens) RevokeToken(ctx context.Context, tokenID, identityID string, expiresAt time.Time) error {
	now := s.deps.Now()
	if !expiresAt.After(now) {
		return nil
	}
	if err := s.deps.Revocations.Insert(ctx, models.NewTokenRevocation(tokenID, identityID, expiresAt, now)); err != nil {
		return err
	}
	s.BumpRevocationVersion(ctx, identityID)
	return nil
}

// RevokeAllForIdentity refuses every token the identity holds.
func (s *AccessTokens) RevokeAllForIdentity(ctx context.Context, identityID string) error {
	if err := s.InsertIdentityRevocation(ctx, s.deps.Revocations, identityID); err != nil {
		return err
	}
	s.BumpRevocationVersion(ctx, identityID)
	return nil
}

// RevokeAllForClientSecret refuses every token issued from a login with the client secret.
func (s *AccessTokens) RevokeAllForClientSecret(ctx context.Context, identityID, clientSecretID string) error {
	if err := s.InsertScopedRevocation(ctx, s.deps.Revocations, identityID, clientSecretID); err != nil {
		return err
	}
	s.BumpRevocationVersion(ctx, identityID)
	return nil
}

// The Insert*/Remove* methods write markers through the caller's store so they
// commit with the write that made the tokens invalid. The caller bumps the
// revocation version after its commit.

func (s *AccessTokens) InsertIdentityRevocation(ctx context.Context, revocations store.RevocationStore, identityID string) error {
	return revocations.Insert(ctx, models.NewIdentityRevocation(identityID, s.deps.Config.MaxTokenAgeSeconds, s.deps.Now()))
}

// InsertScopedRevocation refuses the identity's tokens carrying scope: a client secret id, an auth method or an org id.
func (s *AccessTokens) InsertScopedRevocation(ctx context.Context, revocations store.RevocationStore, identityID, scope string) error {
	return revocations.Insert(ctx, models.NewScopedRevocation(identityID, scope, s.deps.Config.MaxTokenAgeSeconds, s.deps.Now()))
}

func (s *AccessTokens) InsertIdentityDisabledRevocation(ctx context.Context, revocations store.RevocationStore, identityID string) error {
	return revocations.Insert(ctx, models.NewDisabledIdentityRevocation(identityID, s.deps.Config.MaxTokenAgeSeconds, s.deps.Now()))
}

func (s *AccessTokens) RemoveIdentityDisabledRevocations(ctx context.Context, revocations store.RevocationStore, identityID string) error {
	return revocations.DeleteByScope(ctx, identityID, models.IdentityDisabledScope)
}

// RemoveOrgMembershipRevocations lets tokens scoped to the org work again after the identity rejoins it.
func (s *AccessTokens) RemoveOrgMembershipRevocations(ctx context.Context, revocations store.RevocationStore, identityID, orgID string) error {
	return revocations.DeleteByScope(ctx, identityID, orgID)
}

// BumpRevocationVersion drops every cached "not revoked" verdict of the identity.
// A failure only delays the revocation until the verdicts expire, so it is logged.
func (s *AccessTokens) BumpRevocationVersion(ctx context.Context, identityID string) {
	if err := s.deps.RevocationCache.BumpVersion(ctx, identityID); err != nil {
		s.logger.WarnContext(ctx, "Failed to bump identity revocation version", "identityId", identityID, "error", err)
	}
}

// InvalidateTrustedIPs drops the cached trusted IPs of an identity's auth method after they change.
func (s *AccessTokens) InvalidateTrustedIPs(ctx context.Context, identityID string, method auth.IdentityAuthMethod) {
	s.deps.TrustedIPs.Invalidate(ctx, identityID, string(method))
}

// resolveClaims completes a JWT signed before tokens carried their own claims from its row.
func (s *AccessTokens) resolveClaims(ctx context.Context, payload *models.AccessTokenJWTPayload) (models.AccessTokenClaims, error) {
	if payload.HasFullClaims() {
		return models.ClaimsFromFullPayload(payload), nil
	}
	found, err := s.deps.AccessTokens.FindByID(ctx, payload.IdentityAccessTokenID)
	if err != nil {
		return models.AccessTokenClaims{}, err
	}
	if found == nil || found.Token.IsRevoked() {
		return models.AccessTokenClaims{}, errutil.Unauthorized(unknownTokenMessage)
	}
	org, err := s.deps.Organizations.FindAnyOrganization(ctx, found.Token.ScopeOrgID(found.IdentityOrgID))
	if err != nil {
		return models.AccessTokenClaims{}, err
	}
	if org == nil {
		return models.AccessTokenClaims{}, errutil.Unauthorized(unknownTokenMessage)
	}
	rootOrgID, parentOrgID := org.RootOrgID, org.ParentOrgID
	if rootOrgID == "" {
		rootOrgID = org.ID
	}
	if parentOrgID == "" || parentOrgID == org.ID {
		parentOrgID = rootOrgID
	}
	return models.ClaimsFromLegacyToken(payload, models.LegacyTokenSource{
		Token: found.Token, IdentityName: &found.IdentityName, ScopeOrgID: org.ID, RootOrgID: rootOrgID, ParentOrgID: parentOrgID,
	}), nil
}

// assertNotRevoked refuses a token a marker or a missing org membership denies.
// Verdicts are cached per token and stamped with the identity's revocation
// version; a deny that can be undone (membership, disabled identity) only holds
// while the version is unchanged.
func (s *AccessTokens) assertNotRevoked(ctx context.Context, token models.RevocationCheckedToken, prefix models.DenyMessagePrefix) error {
	version, verdict, cacheErr := s.deps.RevocationCache.FindVersionAndVerdict(ctx, token)
	cacheUsable := cacheErr == nil
	if cacheErr != nil {
		s.logger.WarnContext(ctx, "Failed to read identity revocation cache", "identityId", token.IdentityID, "error", cacheErr)
	}
	if verdict != nil {
		holds := version != nil && verdict.V != nil && *verdict.V == *version
		if verdict.Deny != "" && (!models.IsReversibleReason(verdict.Deny) || holds) {
			return errutil.Unauthorized("%s", models.DenyMessage(verdict.Deny, prefix))
		}
		if holds {
			return nil
		}
	}
	stamp := version
	if cacheUsable && stamp == nil {
		seeded, err := s.deps.RevocationCache.SeedVersion(ctx, token.IdentityID)
		if err != nil {
			cacheUsable = false
		}
		stamp = seeded
	}

	scopes := make([]string, 0, 4)
	for _, scope := range []string{models.IdentityDisabledScope, token.ClientSecretID, token.AuthMethod, token.OrgID} {
		if scope != "" {
			scopes = append(scopes, scope)
		}
	}
	markers, err := s.deps.Revocations.FindActiveForToken(ctx, token.TokenID, token.IdentityID, scopes)
	if err != nil {
		return err
	}
	deny := models.FirstDenyReason(markers, token)
	if deny == "" && token.OrgID != "" {
		membership, err := s.deps.Memberships.FindEffectiveOrgMembership(ctx, token.IdentityID, token.OrgID)
		if err != nil {
			return err
		}
		switch {
		case membership == nil:
			deny = models.DenyOrgMembership
		case !membership.IsActive:
			deny = models.DenyOrgMembershipInactive
		}
	}

	if cacheUsable {
		var put *store.RevocationVerdict
		switch {
		case deny != "" && !models.IsReversibleReason(deny):
			put = &store.RevocationVerdict{Deny: deny}
		case stamp != nil:
			put = &store.RevocationVerdict{Deny: deny, V: stamp}
		}
		if put != nil {
			if err := s.deps.RevocationCache.PutVerdict(ctx, token, *put); err != nil {
				s.logger.WarnContext(ctx, "Failed to write identity revocation verdict", "identityId", token.IdentityID, "error", err)
			}
		}
	}
	if deny != "" {
		return errutil.Unauthorized("%s", models.DenyMessage(deny, prefix))
	}
	return nil
}

// PruneExpiredTokens deletes revoked, used up and expired token rows in batches
// and returns how many it deleted. It gives up after repeated failures.
func (s *AccessTokens) PruneExpiredTokens(ctx context.Context) int {
	s.logger.InfoContext(ctx, "frequent-resource-cleanup: remove expired access token started")
	deleted := s.pruneInBatches(ctx, tokenPruneBatchSize, tokenPrunePause, func(ctx context.Context, st Stores) (int, error) {
		return st.AccessTokens.DeleteExpiredBatch(ctx, s.deps.Now(), tokenPruneBatchSize)
	})
	s.logger.InfoContext(ctx, "frequent-resource-cleanup: remove expired access token completed", "deleted", deleted)
	return deleted
}

// PruneExpiredRevocations deletes revocation markers that can no longer match a live token.
func (s *AccessTokens) PruneExpiredRevocations(ctx context.Context) int {
	return s.pruneInBatches(ctx, revocationPruneBatchSize, revocationPrunePause, func(ctx context.Context, st Stores) (int, error) {
		return st.Revocations.DeleteExpiredBatch(ctx, revocationPruneBatchSize)
	})
}

func (s *AccessTokens) pruneInBatches(ctx context.Context, batchSize int, pause time.Duration, deleteBatch func(ctx context.Context, st Stores) (int, error)) int {
	total, failures := 0, 0
	for {
		var deleted int
		err := s.deps.Tx.Run(ctx, func(ctx context.Context, st Stores, _ *pgtx.Tx) error {
			n, err := deleteBatch(ctx, st)
			deleted = n
			return err
		})
		if err != nil {
			failures++
			s.logger.ErrorContext(ctx, "Failed to prune machine identity rows", "error", err, "consecutiveFailures", failures)
			if failures >= pruneMaxConsecutiveFailures {
				return total
			}
		} else {
			failures = 0
			total += deleted
			if deleted < batchSize {
				return total
			}
		}
		select {
		case <-ctx.Done():
			return total
		case <-time.After(pause):
		}
	}
}
