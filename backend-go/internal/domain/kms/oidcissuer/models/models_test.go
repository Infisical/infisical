package models_test

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/kms/oidcissuer/models"
)

var now = time.Date(2026, 10, 27, 12, 0, 0, 0, time.UTC)

func keyCreatedHoursAgo(hours int) models.Key {
	return models.Key{ID: uuid.New(), Name: models.KeyNamePrefix + "k", CreatedAt: now.Add(-time.Duration(hours) * time.Hour)}
}

func TestPlanRotation_CreatesCurrentAndNextKeysOnFirstSign(t *testing.T) {
	assert.Equal(t, models.RotationPlan{KeysToCreate: 2}, models.PlanRotation(nil, now))
	assert.Equal(t, models.RotationPlan{KeysToCreate: 1}, models.PlanRotation([]models.Key{keyCreatedHoursAgo(1)}, now))
}

func TestPlanRotation_DoesNothingInsideTheSigningPeriod(t *testing.T) {
	keys := []models.Key{keyCreatedHoursAgo(47), keyCreatedHoursAgo(23)}
	assert.Equal(t, models.RotationPlan{}, models.PlanRotation(keys, now))
}

func TestPlanRotation_RotatesAfterASigningPeriodKeepingThreeKeys(t *testing.T) {
	two := []models.Key{keyCreatedHoursAgo(48), keyCreatedHoursAgo(24)}
	assert.Equal(t, models.RotationPlan{KeysToCreate: 1}, models.PlanRotation(two, now))

	three := []models.Key{keyCreatedHoursAgo(72), keyCreatedHoursAgo(48), keyCreatedHoursAgo(24)}
	assert.Equal(t, models.RotationPlan{KeysToCreate: 1, KeysToDelete: []uuid.UUID{three[0].ID}}, models.PlanRotation(three, now))
}

func TestSigningKey_IsTheSecondNewest(t *testing.T) {
	keys := []models.Key{keyCreatedHoursAgo(48), keyCreatedHoursAgo(24), keyCreatedHoursAgo(1)}
	signing, ok := models.SigningKey(keys)
	require.True(t, ok)
	assert.Equal(t, keys[1].ID, signing.ID)
	_, ok = models.SigningKey(keys[2:])
	assert.False(t, ok)
}

func TestIssuerKeys_IgnoresOtherReservedKeys(t *testing.T) {
	other := models.Key{ID: uuid.New(), Name: "ca-signing"}
	issuer := keyCreatedHoursAgo(1)
	assert.Equal(t, []models.Key{issuer}, models.IssuerKeys([]models.Key{other, issuer}))
}

func TestTokenTTL_DefaultsAndCaps(t *testing.T) {
	assert.Equal(t, 5*time.Minute, models.TokenTTL(nil))
	short, long := time.Minute, 2*time.Hour
	assert.Equal(t, time.Minute, models.TokenTTL(&short))
	assert.Equal(t, time.Hour, models.TokenTTL(&long))
}

func TestSignJWT_VerifiesAgainstThePublishedJWK(t *testing.T) {
	privateKey, err := rsa.GenerateKey(rand.Reader, 2048)
	require.NoError(t, err)
	spki, err := x509.MarshalPKIXPublicKey(&privateKey.PublicKey)
	require.NoError(t, err)
	jwk, err := models.NewJWK(spki)
	require.NoError(t, err)
	assert.Equal(t, "AQAB", jwk.E)
	assert.Equal(t, "RS256", jwk.Alg)

	token, err := models.SignJWT(jwk.Kid, models.Claims{Issuer: "https://issuer.test", Subject: "app-connection:1", Audience: "api://test"},
		func(input []byte) ([]byte, error) {
			digest := sha256.Sum256(input)
			return rsa.SignPKCS1v15(rand.Reader, privateKey, crypto.SHA256, digest[:])
		})
	require.NoError(t, err)

	parts := strings.Split(token, ".")
	require.Len(t, parts, 3)
	header, err := base64.RawURLEncoding.DecodeString(parts[0])
	require.NoError(t, err)
	assert.JSONEq(t, `{"alg":"RS256","typ":"JWT","kid":"`+jwk.Kid+`"}`, string(header))
	var claims map[string]any
	payload, err := base64.RawURLEncoding.DecodeString(parts[1])
	require.NoError(t, err)
	require.NoError(t, json.Unmarshal(payload, &claims))
	assert.Equal(t, "app-connection:1", claims["sub"])
	assert.NotContains(t, claims, "project_id")

	n, err := base64.RawURLEncoding.DecodeString(jwk.N)
	require.NoError(t, err)
	signature, err := base64.RawURLEncoding.DecodeString(parts[2])
	require.NoError(t, err)
	digest := sha256.Sum256([]byte(parts[0] + "." + parts[1]))
	published := &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: 65537}
	assert.NoError(t, rsa.VerifyPKCS1v15(published, crypto.SHA256, digest[:], signature))
}

func TestNewJWK_RefusesANonRSAKey(t *testing.T) {
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	require.NoError(t, err)
	spki, err := x509.MarshalPKIXPublicKey(&ecKey.PublicKey)
	require.NoError(t, err)
	_, err = models.NewJWK(spki)
	assert.ErrorIs(t, err, models.ErrNotRSA)
}
