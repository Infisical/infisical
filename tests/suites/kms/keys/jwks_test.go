package keys_test

import (
	"context"
	"crypto"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"maps"
	"math/big"
	"net/http"
	"slices"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/kms"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// publishableKey is a key with the fields the key routes add for publishing its public key.
type publishableKey struct {
	kms.Key
	IsPublicKeyPublished bool    `json:"isPublicKeyPublished"`
	Kid                  *string `json:"kid"`
}

func readKey(t *testing.T, p *fixture.Project, keyID uuid.UUID) publishableKey {
	t.Helper()
	res, err := p.Tenant().Admin.API.GetKmsKeyByIdWithResponse(t.Context(), keyID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return kms.Decode[struct{ Key publishableKey }](t, res.Body).Key
}

func createKey(t *testing.T, client *api.ClientWithResponses, body map[string]any) *api.CreateKmsKeyResponse {
	t.Helper()
	res, err := client.CreateKmsKeyWithBodyWithResponse(t.Context(), "application/json", kms.JSON(t, body))
	require.NoError(t, err)
	return res
}

func updateKey(t *testing.T, client *api.ClientWithResponses, keyID uuid.UUID, body map[string]any) *api.UpdateKmsKeyResponse {
	t.Helper()
	res, err := client.UpdateKmsKeyWithBodyWithResponse(t.Context(), keyID, "application/json", kms.JSON(t, body))
	require.NoError(t, err)
	return res
}

func setPublished(t *testing.T, p *fixture.Project, keyID uuid.UUID, published bool) publishableKey {
	t.Helper()
	res := updateKey(t, p.Tenant().Admin.API, keyID, map[string]any{"isPublicKeyPublished": published})
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return kms.Decode[struct{ Key publishableKey }](t, res.Body).Key
}

func newSigningKey(t *testing.T, p *fixture.Project) kms.Key {
	t.Helper()
	return kms.NewKey(t, p, kms.WithUsage(kms.SignVerify), kms.WithAlgorithm("RSA_4096"))
}

// fetchJWKS calls the JWKS route with no credentials, the way a verifier does.
func fetchJWKS(t *testing.T, tn *harness.Tenant, keyID uuid.UUID, editors ...api.RequestEditorFn) *api.GetKmsKeyPublicJwksResponse {
	t.Helper()
	res, err := tn.Anonymous(t).GetKmsKeyPublicJwksWithResponse(t.Context(), keyID, editors...)
	require.NoError(t, err)
	return res
}

func requireServed(t *testing.T, tn *harness.Tenant, keyID uuid.UUID) {
	t.Helper()
	res := fetchJWKS(t, tn, keyID)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	require.Len(t, res.JSON200.Keys, 1)
}

// requireJWKMembers requires the raw JWKS to hold one key with exactly these members, so a private member or an
// unexpected alg cannot slip past the typed response.
func requireJWKMembers(t *testing.T, body []byte, members ...string) {
	t.Helper()
	set := kms.Decode[map[string][]map[string]any](t, body)
	require.Len(t, set, 1)
	require.Len(t, set["keys"], 1)
	require.ElementsMatch(t, members, slices.Collect(maps.Keys(set["keys"][0])))
}

// rawKey is the key object of a create response, keeping absent and null fields apart.
func rawKey(t *testing.T, body []byte) map[string]any {
	t.Helper()
	return kms.Decode[struct{ Key map[string]any }](t, body).Key
}

func requireHidden(t *testing.T, tn *harness.Tenant, keyID uuid.UUID) {
	t.Helper()
	res := fetchJWKS(t, tn, keyID)
	requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
	require.Equal(t, "KMS key with ID '"+keyID.String()+"' not found", apierr.Message(res.Body))
}

func TestKmsKey_PublicJwks(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should serve a JWKS that verifies a JWT signed through the sign API when the key is published", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newProject(t, tn)
		key := newSigningKey(t, proj)
		kid := key.ID.String() + ":v1"
		signingInput := base64.RawURLEncoding.EncodeToString([]byte(`{"alg":"RS256","typ":"JWT","kid":"`+kid+`"}`)) + "." +
			base64.RawURLEncoding.EncodeToString([]byte(`{"sub":"service"}`))

		// Action
		published := setPublished(t, proj, key.ID, true)
		signed, err := tn.Admin.API.SignWithKmsKeyWithBodyWithResponse(t.Context(), key.ID, "application/json",
			kms.JSON(t, map[string]any{"signingAlgorithm": "RSASSA_PKCS1_V1_5_SHA_256", "data": b64(signingInput)}))
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, signed.StatusCode(), signed.Body)
		jwks := fetchJWKS(t, tn, key.ID)

		// Assert
		require.True(t, published.IsPublicKeyPublished)
		require.NotNil(t, published.Kid)
		require.Equal(t, kid, *published.Kid)
		requireStatus(t, http.StatusOK, jwks.StatusCode(), jwks.Body)
		require.Len(t, jwks.JSON200.Keys, 1)
		jwk := jwks.JSON200.Keys[0]
		require.Equal(t, []string{"RSA", "sig", kid}, []string{jwk.Kty, jwk.Use, jwk.Kid})
		requireJWKMembers(t, jwks.Body, "kty", "use", "kid", "n", "e")
		require.NotNil(t, jwk.N)
		require.NotNil(t, jwk.E)
		modulus, err := base64.RawURLEncoding.DecodeString(*jwk.N)
		require.NoError(t, err)
		exponent, err := base64.RawURLEncoding.DecodeString(*jwk.E)
		require.NoError(t, err)
		signature, err := base64.StdEncoding.DecodeString(kms.Decode[struct{ Signature string }](t, signed.Body).Signature)
		require.NoError(t, err)
		digest := sha256.Sum256([]byte(signingInput))
		require.NoError(t, rsa.VerifyPKCS1v15(
			&rsa.PublicKey{N: new(big.Int).SetBytes(modulus), E: int(new(big.Int).SetBytes(exponent).Int64())},
			crypto.SHA256, digest[:], signature))
	})

	t.Run("should serve an ES256 key when an ECC P-256 key is published at creation", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newProject(t, tn)
		body := kms.CreateBody(proj, kms.WithUsage(kms.SignVerify), kms.WithAlgorithm("ECC_NIST_P256"))
		body["isPublicKeyPublished"] = true

		// Action
		res := createKey(t, tn.Admin.API, body)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		key := kms.Decode[struct{ Key publishableKey }](t, res.Body).Key
		jwks := fetchJWKS(t, tn, key.ID)

		// Assert
		require.True(t, key.IsPublicKeyPublished)
		requireStatus(t, http.StatusOK, jwks.StatusCode(), jwks.Body)
		require.Len(t, jwks.JSON200.Keys, 1)
		jwk := jwks.JSON200.Keys[0]
		require.NotNil(t, jwk.Crv)
		require.NotNil(t, jwk.Alg)
		require.Equal(t, []string{"EC", "P-256", "ES256", key.ID.String() + ":v1"}, []string{jwk.Kty, *jwk.Crv, *jwk.Alg, jwk.Kid})
		requireJWKMembers(t, jwks.Body, "kty", "use", "kid", "alg", "crv", "x", "y")
	})

	t.Run("should answer 304 when the request carries the JWKS's ETag", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newProject(t, tn)
		key := newSigningKey(t, proj)
		setPublished(t, proj, key.ID, true)
		first := fetchJWKS(t, tn, key.ID)
		requireStatus(t, http.StatusOK, first.StatusCode(), first.Body)
		etag := first.HTTPResponse.Header.Get("ETag")

		// Action
		conditional := fetchJWKS(t, tn, key.ID, func(_ context.Context, req *http.Request) error {
			req.Header.Set("If-None-Match", etag)
			return nil
		})

		// Assert
		require.NotEmpty(t, etag)
		require.Equal(t, "public, max-age=300", first.HTTPResponse.Header.Get("Cache-Control"))
		requireStatus(t, http.StatusNotModified, conditional.StatusCode(), conditional.Body)
		require.Empty(t, conditional.Body)
	})

	t.Run("should answer 404 when the key does not exist or was never published", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		key := newSigningKey(t, newProject(t, tn))

		// Action + Assert
		requireHidden(t, tn, uuid.New())
		requireHidden(t, tn, key.ID)
	})

	t.Run("should answer 404 at once when a key whose JWKS was just served is unpublished, and serve it again once republished", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newProject(t, tn)
		key := newSigningKey(t, proj)
		setPublished(t, proj, key.ID, true)
		requireServed(t, tn, key.ID)

		// Action + Assert
		setPublished(t, proj, key.ID, false)
		requireHidden(t, tn, key.ID)
		setPublished(t, proj, key.ID, true)
		requireServed(t, tn, key.ID)
	})

	t.Run("should answer 404 at once when a served key is disabled, and serve it again once re-enabled", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newProject(t, tn)
		key := newSigningKey(t, proj)
		setPublished(t, proj, key.ID, true)
		requireServed(t, tn, key.ID)

		// Action + Assert
		setDisabled(t, proj, key.ID, true)
		requireHidden(t, tn, key.ID)
		setDisabled(t, proj, key.ID, false)
		requireServed(t, tn, key.ID)
	})

	t.Run("should answer 404 at once when a key whose JWKS was just served is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newProject(t, tn)
		key := newSigningKey(t, proj)
		setPublished(t, proj, key.ID, true)
		requireServed(t, tn, key.ID)

		// Action
		res, err := tn.Admin.API.DeleteKmsKeyWithResponse(t.Context(), key.ID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)

		// Assert
		requireHidden(t, tn, key.ID)
	})

	for _, c := range []struct{ name, usage, algorithm string }{
		{"AES", kms.EncryptDecrypt, "aes-256-gcm"},
		{"ML-DSA", kms.SignVerify, "ML_DSA_65"},
	} {
		t.Run("should refuse publishing and change nothing when the key is "+c.name, func(t *testing.T) {
			t.Parallel()

			// Setup
			tn := h.NewTenant(t)
			proj := newProject(t, tn)
			made := createKey(t, tn.Admin.API,
				kms.CreateBody(proj, kms.WithName("private-only"), kms.WithUsage(c.usage), kms.WithAlgorithm(c.algorithm)))
			requireStatus(t, http.StatusOK, made.StatusCode(), made.Body)
			key := kms.Decode[struct{ Key kms.Key }](t, made.Body).Key
			body := kms.CreateBody(proj, kms.WithName("never-made"), kms.WithUsage(c.usage), kms.WithAlgorithm(c.algorithm))
			body["isPublicKeyPublished"] = true
			before := readKey(t, proj, key.ID)

			// Action
			update := updateKey(t, tn.Admin.API, key.ID, map[string]any{"isPublicKeyPublished": true})
			create := createKey(t, tn.Admin.API, body)

			// Assert
			const reason = "' can't publish its public key. Only sign-verify keys using RSA, ECC or ED25519 can be published."
			requireStatus(t, http.StatusBadRequest, update.StatusCode(), update.Body)
			require.Equal(t, "Key 'private-only"+reason, apierr.Message(update.Body))
			requireStatus(t, http.StatusBadRequest, create.StatusCode(), create.Body)
			require.Equal(t, "Key 'never-made"+reason, apierr.Message(create.Body))
			require.Contains(t, rawKey(t, made.Body), "kid")
			require.Nil(t, rawKey(t, made.Body)["kid"])
			require.Nil(t, before.Kid)
			require.Equal(t, before, readKey(t, proj, key.ID))
			require.False(t, before.IsPublicKeyPublished)
			require.Equal(t, []string{"private-only"}, keyNames(t, proj))
		})
	}

	t.Run("should refuse a member publishing a key at creation or on update, and change nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newProject(t, tn)
		key := kms.NewKey(t, proj, kms.WithName("admin-key"), kms.WithUsage(kms.SignVerify), kms.WithAlgorithm("RSA_4096"))
		member := proj.NewMachineIdentity(t, fixture.WithRoles("member"))
		body := kms.CreateBody(proj, kms.WithUsage(kms.SignVerify), kms.WithAlgorithm("RSA_4096"))
		body["isPublicKeyPublished"] = true
		before := readKey(t, proj, key.ID)

		// Action
		update := updateKey(t, member.API, key.ID, map[string]any{"isPublicKeyPublished": true})
		create := createKey(t, member.API, body)

		// Assert
		for _, res := range []api.Responder{update, create} {
			requireStatus(t, http.StatusForbidden, res.Base().StatusCode(), res.Base().Body)
			require.Equal(t, "You are not allowed to publish-public-key on cmek", apierr.Message(res.Base().Body))
		}
		require.Equal(t, before, readKey(t, proj, key.ID))
		require.Equal(t, []string{"admin-key"}, keyNames(t, proj))
		requireHidden(t, tn, key.ID)
	})

	t.Run("should let a member edit a key and create an unpublished one", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newProject(t, tn)
		key := newSigningKey(t, proj)
		member := proj.NewMachineIdentity(t, fixture.WithRoles("member"))

		// Action
		update := updateKey(t, member.API, key.ID, map[string]any{"description": "edited"})
		create := createKey(t, member.API, kms.CreateBody(proj, kms.WithUsage(kms.SignVerify), kms.WithAlgorithm("RSA_4096")))

		// Assert
		requireStatus(t, http.StatusOK, update.StatusCode(), update.Body)
		require.Equal(t, new("edited"), readKey(t, proj, key.ID).Description)
		requireHidden(t, tn, key.ID)
		requireStatus(t, http.StatusOK, create.StatusCode(), create.Body)
		require.Contains(t, rawKey(t, create.Body), "isPublicKeyPublished")
		require.Equal(t, false, rawKey(t, create.Body)["isPublicKeyPublished"])
		requireHidden(t, tn, kms.Decode[struct{ Key kms.Key }](t, create.Body).Key.ID)
	})
}
