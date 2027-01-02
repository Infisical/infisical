package service_test

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/kms/oidcissuer/models"
	"github.com/infisical/api/internal/domain/kms/oidcissuer/service"
	oidcissuertest "github.com/infisical/api/internal/domain/kms/oidcissuer/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/keystore"
)

type harness struct {
	svc   *service.Service
	keys  *oidcissuertest.FakeKeys
	locks *oidcissuertest.FakeLocks
	audit *oidcissuertest.FakeAudit
	cache *keystore.MemoryKeyStore
	now   time.Time
	org   uuid.UUID
}

func newHarness(t *testing.T, siteURL string) *harness {
	t.Helper()
	h := &harness{
		locks: &oidcissuertest.FakeLocks{}, audit: &oidcissuertest.FakeAudit{}, cache: keystore.NewMemoryKeyStore(),
		now: time.Date(2026, 10, 27, 12, 0, 0, 0, time.UTC), org: uuid.New(),
	}
	clock := func() time.Time { return h.now }
	h.keys = oidcissuertest.NewFakeKeys(clock)
	h.svc = service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Keys: h.keys, Cache: h.cache, Locks: h.locks, Audit: h.audit, SiteURL: siteURL, Now: clock,
	})
	return h
}

func (h *harness) sign(t *testing.T, projectID *string, ttl *time.Duration) (string, error) {
	t.Helper()
	return h.svc.SignToken(t.Context(), service.SignTokenInput{
		Connection: service.Connection{ID: "conn-1", Name: "aws-prod", OrgID: h.org, ProjectID: projectID},
		Audience:   "sts.amazonaws.com", TTL: ttl,
	})
}

func decode(t *testing.T, token string) (header, claims map[string]any) {
	t.Helper()
	parts := strings.Split(token, ".")
	require.Len(t, parts, 3)
	for i, out := range []*map[string]any{&header, &claims} {
		raw, err := base64.RawURLEncoding.DecodeString(parts[i])
		require.NoError(t, err)
		require.NoError(t, json.Unmarshal(raw, out))
	}
	return header, claims
}

func TestSignToken_FirstSignCreatesTwoKeysAndSignsWithTheOlder(t *testing.T) {
	h := newHarness(t, "https://app.example.com")
	project := "proj-1"

	token, err := h.sign(t, &project, nil)
	require.NoError(t, err)

	keys := h.keys.Snapshot(h.org)
	require.Len(t, keys, 2)
	for _, key := range keys {
		assert.Regexp(t, `^oidc-issuer-[a-z0-9]{8}$`, key.Name)
	}
	assert.Equal(t, []uuid.UUID{keys[0].ID}, h.keys.Signatures)
	assert.Equal(t, []bool{true}, h.locks.Waited, "an organization with no signing key waits for the lock")
	assert.Equal(t, 1, h.locks.Released)

	header, claims := decode(t, token)
	jwks, err := h.svc.JWKS(t.Context(), h.org)
	require.NoError(t, err)
	require.Len(t, jwks.Keys, 2)
	assert.Equal(t, map[string]any{"alg": "RS256", "typ": "JWT", "kid": jwks.Keys[0].Kid}, header)
	issuer := "https://app.example.com/api/v1/oidc-issuer/organizations/" + h.org.String()
	assert.Equal(t, issuer, claims["iss"])
	assert.Equal(t, "app-connection:conn-1", claims["sub"])
	assert.Equal(t, "sts.amazonaws.com", claims["aud"])
	assert.Equal(t, "proj-1", claims["project_id"])
	assert.InDelta(t, h.now.Unix(), claims["iat"], 0)
	assert.Equal(t, claims["iat"], claims["nbf"])
	assert.InDelta(t, h.now.Unix()+300, claims["exp"], 0)
	_, err = uuid.Parse(claims["jti"].(string))
	assert.NoError(t, err)

	parts := strings.Split(token, ".")
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	require.NoError(t, err)
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	assert.NoError(t, rsa.VerifyPKCS1v15(h.keys.PublicKeyRSA(), crypto.SHA256, digest[:], signature))

	assert.Equal(t, []service.IssuedToken{{
		OrgID: h.org, ProjectID: &project, ConnectionID: "conn-1", ConnectionName: "aws-prod", Audience: "sts.amazonaws.com",
	}}, h.audit.Issued)
}

func TestSignToken_TTLIsCappedAndProjectClaimOmitted(t *testing.T) {
	h := newHarness(t, "https://app.example.com")
	long := 3 * time.Hour
	token, err := h.sign(t, nil, &long)
	require.NoError(t, err)
	_, claims := decode(t, token)
	assert.InDelta(t, h.now.Unix()+3600, claims["exp"], 0)
	assert.NotContains(t, claims, "project_id")
}

func TestSignToken_RotatesAfterASigningPeriodAndKeepsThreeKeys(t *testing.T) {
	h := newHarness(t, "https://app.example.com")
	_, err := h.sign(t, nil, nil)
	require.NoError(t, err)
	first := h.keys.Snapshot(h.org)

	_, err = h.sign(t, nil, nil)
	require.NoError(t, err)
	assert.Equal(t, first, h.keys.Snapshot(h.org), "no rotation inside the signing period")

	h.now = h.now.Add(24 * time.Hour)
	_, err = h.sign(t, nil, nil)
	require.NoError(t, err)
	second := h.keys.Snapshot(h.org)
	require.Len(t, second, 3)
	assert.Equal(t, first[1].ID, h.keys.Signatures[len(h.keys.Signatures)-1], "the previously published next key now signs")
	assert.Equal(t, []bool{true, false}, h.locks.Waited)

	h.now = h.now.Add(24 * time.Hour)
	_, err = h.sign(t, nil, nil)
	require.NoError(t, err)
	third := h.keys.Snapshot(h.org)
	require.Len(t, third, 3)
	assert.Equal(t, second[1:], third[:2], "the oldest key is retired")
	assert.Equal(t, second[2].ID, h.keys.Signatures[len(h.keys.Signatures)-1])

	jwks, err := h.svc.JWKS(t.Context(), h.org)
	require.NoError(t, err)
	assert.Len(t, jwks.Keys, 3)
}

func TestSignToken_KeepsSigningWhileAnotherRequestRotates(t *testing.T) {
	h := newHarness(t, "https://app.example.com")
	_, err := h.sign(t, nil, nil)
	require.NoError(t, err)
	before := h.keys.Snapshot(h.org)

	h.now = h.now.Add(24 * time.Hour)
	h.locks.Held = true
	_, err = h.sign(t, nil, nil)
	require.NoError(t, err)
	assert.Equal(t, before, h.keys.Snapshot(h.org))
	assert.Equal(t, before[0].ID, h.keys.Signatures[len(h.keys.Signatures)-1])
}

func TestSignToken_Rejections(t *testing.T) {
	t.Run("SITE_URL is not set", func(t *testing.T) {
		h := newHarness(t, "")
		_, err := h.sign(t, nil, nil)
		var apiErr *errutil.Error
		require.ErrorAs(t, err, &apiErr)
		assert.Equal(t, 400, apiErr.Status)
		assert.Equal(t, "The OIDC issuer is unavailable because SITE_URL is not set. Set it to this instance's public URL.", apiErr.Message)
		assert.Empty(t, h.keys.Snapshot(h.org))
		assert.Empty(t, h.audit.Issued)
	})

	t.Run("no signing key and the rotation lock is held", func(t *testing.T) {
		h := newHarness(t, "https://app.example.com")
		h.locks.Held = true
		_, err := h.sign(t, nil, nil)
		var apiErr *errutil.Error
		require.ErrorAs(t, err, &apiErr)
		assert.Equal(t, 500, apiErr.Status)
		assert.Equal(t, "Timed out creating the OIDC issuer signing keys for organization '"+h.org.String()+"'. Try again.", apiErr.Message)
		assert.Empty(t, h.keys.Snapshot(h.org))
		assert.Empty(t, h.keys.Signatures)
		assert.Empty(t, h.audit.Issued)
	})
}

func TestJWKS_EmptySetIsNotCachedAndOtherReservedKeysAreIgnored(t *testing.T) {
	h := newHarness(t, "https://app.example.com")
	h.keys.Put(h.org, "ca-signing", h.now)

	jwks, err := h.svc.JWKS(t.Context(), h.org)
	require.NoError(t, err)
	assert.Empty(t, jwks.Keys)
	cached, err := h.cache.GetItem(t.Context(), keystore.PrefixOidcIssuerJwks(h.org.String()))
	require.NoError(t, err)
	assert.Empty(t, cached)

	_, err = h.sign(t, nil, nil)
	require.NoError(t, err)
	jwks, err = h.svc.JWKS(t.Context(), h.org)
	require.NoError(t, err)
	assert.Len(t, jwks.Keys, 2)
	assert.Equal(t, models.JWK{Kty: "RSA", N: jwks.Keys[0].N, E: "AQAB", Kid: jwks.Keys[0].Kid, Alg: "RS256", Use: "sig"}, jwks.Keys[0])
}

// deletedKey reports a key KMS Core lists but can no longer load, as happens when a concurrent
// rotation deletes it mid-build.
type deletedKey struct {
	*oidcissuertest.FakeKeys
	gone models.Key
}

func (d deletedKey) ListReservedSigningKeys(ctx context.Context, orgID uuid.UUID) ([]models.Key, error) {
	keys, err := d.FakeKeys.ListReservedSigningKeys(ctx, orgID)
	return append([]models.Key{d.gone}, keys...), err
}

func TestJWKS_SkipsAKeyDeletedMidBuild(t *testing.T) {
	h := newHarness(t, "https://app.example.com")
	h.keys.Put(h.org, "oidc-issuer-live", h.now)
	svc := service.New(t.Context(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{
		Keys:  deletedKey{h.keys, models.Key{ID: uuid.New(), Name: "oidc-issuer-gone"}},
		Cache: h.cache, Locks: h.locks, Audit: h.audit, SiteURL: "https://app.example.com",
	})

	jwks, err := svc.JWKS(t.Context(), h.org)
	require.NoError(t, err)
	assert.Len(t, jwks.Keys, 1)
}

func TestDiscoveryDocument(t *testing.T) {
	h := newHarness(t, "https://app.example.com")
	doc, err := h.svc.DiscoveryDocument(h.org)
	require.NoError(t, err)
	issuer := "https://app.example.com/api/v1/oidc-issuer/organizations/" + h.org.String()
	assert.Equal(t, &service.DiscoveryDocument{
		Issuer: issuer, JWKSURI: issuer + "/.well-known/jwks.json",
		ResponseTypes: []string{"id_token"}, SubjectTypes: []string{"public"}, SigningAlgorithms: []string{"RS256"},
		Scopes: []string{"openid"}, Claims: []string{"iss", "sub", "aud", "exp", "iat", "nbf", "jti", "project_id"},
	}, doc)

	_, err = newHarness(t, "").svc.DiscoveryDocument(h.org)
	assert.Error(t, err)
}
