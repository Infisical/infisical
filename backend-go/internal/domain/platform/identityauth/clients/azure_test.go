package clients

import (
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	azureTenant   = "tenant-1"
	azureResource = "https://management.azure.com/"
	azureKeysURL  = "https://login.microsoftonline.com/tenant-1/discovery/keys"
)

func assertAPIError(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) || apiErr.Status != status || apiErr.Name != name || apiErr.Message != message {
		t.Fatalf("error = %v, want %d %s %q", err, status, name, message)
	}
}

func azureKeys(s *signer, kid string) map[string]any {
	return map[string]any{"keys": []map[string]any{{"kid": kid, "x5c": []string{s.certBase64()}}}}
}

func azureClaims(overrides jwt.MapClaims) jwt.MapClaims {
	claims := jwt.MapClaims{
		"aud": azureResource, "iss": "https://sts.windows.net/tenant-1/", "tid": azureTenant, "oid": "principal-1",
		"exp": time.Now().Add(time.Hour).Unix(),
	}
	for k, v := range overrides {
		claims[k] = v
	}
	return claims
}

func TestAzureVerifyToken(t *testing.T) {
	s := newSigner(t)
	provider := func(t *testing.T) *fakeProvider {
		return &fakeProvider{t: t, responses: map[string]any{azureKeysURL: azureKeys(s, "kid-1")}}
	}

	t.Run("verifies the token with the tenant's signing key, resource and issuer", func(t *testing.T) {
		p := provider(t)
		caller, err := (&Azure{HTTP: p.client()}).VerifyToken(t.Context(), azureTenant, azureResource, s.sign(t, "kid-1", azureClaims(nil)))
		if err != nil || caller != (models.AzureCaller{TenantID: azureTenant, ObjectID: "principal-1"}) {
			t.Fatalf("VerifyToken = %+v, %v", caller, err)
		}
		if len(p.requested) != 1 || p.requested[0] != azureKeysURL {
			t.Fatalf("requested %v", p.requested)
		}
	})

	t.Run("drops the resource's trailing slash when the token's audience has none", func(t *testing.T) {
		token := s.sign(t, "kid-1", azureClaims(jwt.MapClaims{"aud": "https://management.azure.com&client_id=value"}))
		_, err := (&Azure{HTTP: provider(t).client()}).VerifyToken(t.Context(), azureTenant, "https://management.azure.com&client_id=value/", token)
		if err != nil {
			t.Fatalf("VerifyToken: %v", err)
		}
	})

	t.Run("refuses a token signed by a key the tenant does not publish", func(t *testing.T) {
		_, err := (&Azure{HTTP: provider(t).client()}).VerifyToken(t.Context(), azureTenant, azureResource, s.sign(t, "kid-9", azureClaims(nil)))
		assertAPIError(t, err, http.StatusUnauthorized, "UnauthorizedError", "Invalid signing key")
	})

	refused := []struct {
		name    string
		token   func(t *testing.T) string
		message string
	}{
		{"another audience", func(t *testing.T) string {
			return s.sign(t, "kid-1", azureClaims(jwt.MapClaims{"aud": "https://vault.azure.net/"}))
		},
			"jwt audience invalid. expected: " + azureResource},
		{"another tenant's issuer", func(t *testing.T) string {
			return s.sign(t, "kid-1", azureClaims(jwt.MapClaims{"iss": "https://sts.windows.net/tenant-2/"}))
		}, "jwt issuer invalid. expected: https://sts.windows.net/tenant-1/"},
		{"an expired token", func(t *testing.T) string {
			return s.sign(t, "kid-1", azureClaims(jwt.MapClaims{"exp": time.Now().Add(-time.Hour).Unix()}))
		}, "Your token has expired. Please re-authenticate."},
		{"a token signed by another key under a published key id", func(t *testing.T) string {
			return newSigner(t).sign(t, "kid-1", azureClaims(nil))
		}, "invalid signature"},
		{"a token that is not a JWT", func(*testing.T) string { return "not-a-jwt" },
			"The provided access token is malformed. Please use a valid token or generate a new one and try again."},
	}
	for _, tc := range refused {
		t.Run("refuses "+tc.name, func(t *testing.T) {
			_, err := (&Azure{HTTP: provider(t).client()}).VerifyToken(t.Context(), azureTenant, azureResource, tc.token(t))
			assertAPIError(t, err, http.StatusForbidden, "TokenError", tc.message)
		})
	}

	t.Run("a tenant whose keys cannot be fetched is a server error", func(t *testing.T) {
		p := &fakeProvider{t: t, responses: map[string]any{}}
		_, err := (&Azure{HTTP: p.client()}).VerifyToken(t.Context(), azureTenant, azureResource, s.sign(t, "kid-1", azureClaims(nil)))
		var apiErr *errutil.Error
		if !errors.As(err, &apiErr) || apiErr.Status != http.StatusInternalServerError {
			t.Fatalf("error = %v, want 500", err)
		}
	})
}
