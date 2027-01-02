package clients

import (
	"net/http"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
)

const (
	gcpAudience       = "identity-1"
	gcpServiceAccount = "app@demo.iam.gserviceaccount.com"
	gcpAccountCerts   = "https://www.googleapis.com/service_accounts/v1/metadata/x509/app@demo.iam.gserviceaccount.com"
)

func TestGCPVerifyIDToken(t *testing.T) {
	s := newSigner(t)
	verifier := func(t *testing.T) *GCP {
		p := &fakeProvider{t: t, responses: map[string]any{googleSignonCertsURL: map[string]string{"kid-1": s.certPEM()}}}
		return &GCP{HTTP: p.client()}
	}
	claims := func(overrides jwt.MapClaims) jwt.MapClaims {
		c := jwt.MapClaims{
			"aud": gcpAudience, "iss": "https://accounts.google.com", "email": gcpServiceAccount,
			"iat": time.Now().Add(-time.Minute).Unix(), "exp": time.Now().Add(time.Hour).Unix(),
			"google": map[string]any{"compute_engine": map[string]any{"project_id": "demo", "zone": "us-central1-a"}},
		}
		for k, v := range overrides {
			if v == nil {
				delete(c, k)
				continue
			}
			c[k] = v
		}
		return c
	}

	t.Run("returns the service account and the instance the token was minted on", func(t *testing.T) {
		caller, err := verifier(t).VerifyToken(t.Context(), models.GCPAuthTypeGCE, gcpAudience, s.sign(t, "kid-1", claims(nil)))
		if err != nil || caller.Email != gcpServiceAccount || caller.ComputeEngine == nil ||
			*caller.ComputeEngine != (models.GCPComputeEngine{ProjectID: "demo", Zone: "us-central1-a"}) {
			t.Fatalf("VerifyToken = %+v, %v", caller, err)
		}
	})

	t.Run("a token minted off an instance carries no Compute Engine details", func(t *testing.T) {
		caller, err := verifier(t).VerifyToken(t.Context(), models.GCPAuthTypeGCE, gcpAudience, s.sign(t, "kid-1", claims(jwt.MapClaims{"google": nil})))
		if err != nil || caller.ComputeEngine != nil {
			t.Fatalf("VerifyToken = %+v, %v", caller, err)
		}
	})

	refused := []struct {
		name    string
		token   func(t *testing.T) string
		message string
	}{
		{"a token minted for another identity", func(t *testing.T) string { return s.sign(t, "kid-1", claims(jwt.MapClaims{"aud": "identity-2"})) }, "Invalid GCP ID token"},
		{"another issuer", func(t *testing.T) string {
			return s.sign(t, "kid-1", claims(jwt.MapClaims{"iss": "https://evil.example"}))
		}, "Invalid GCP ID token"},
		{"an expired token", func(t *testing.T) string {
			return s.sign(t, "kid-1", claims(jwt.MapClaims{"exp": time.Now().Add(-time.Hour).Unix()}))
		}, "Invalid GCP ID token"},
		{"a key Google does not publish", func(t *testing.T) string { return s.sign(t, "kid-9", claims(nil)) }, "Invalid GCP ID token"},
		{"another key under a published key id", func(t *testing.T) string { return newSigner(t).sign(t, "kid-1", claims(nil)) }, "Invalid GCP ID token"},
		{"a token without an email", func(t *testing.T) string { return s.sign(t, "kid-1", claims(jwt.MapClaims{"email": nil})) },
			"GCP ID token is missing an email claim"},
	}
	for _, tc := range refused {
		t.Run("refuses "+tc.name, func(t *testing.T) {
			_, err := verifier(t).VerifyToken(t.Context(), models.GCPAuthTypeGCE, gcpAudience, tc.token(t))
			assertAPIError(t, err, http.StatusUnauthorized, "UnauthorizedError", tc.message)
		})
	}
}

func TestGCPVerifyServiceAccountJWT(t *testing.T) {
	s := newSigner(t)
	newProvider := func(t *testing.T) *fakeProvider {
		return &fakeProvider{t: t, responses: map[string]any{gcpAccountCerts: map[string]string{"kid-1": s.certPEM()}}}
	}
	claims := func(overrides jwt.MapClaims) jwt.MapClaims {
		c := jwt.MapClaims{"aud": gcpAudience, "sub": gcpServiceAccount, "exp": time.Now().Add(time.Hour).Unix()}
		for k, v := range overrides {
			c[k] = v
		}
		return c
	}

	t.Run("verifies against the service account's own certificates", func(t *testing.T) {
		p := newProvider(t)
		caller, err := (&GCP{HTTP: p.client()}).VerifyToken(t.Context(), models.GCPAuthTypeIAM, gcpAudience, s.sign(t, "kid-1", claims(nil)))
		if err != nil || caller.Email != gcpServiceAccount || caller.ComputeEngine != nil {
			t.Fatalf("VerifyToken = %+v, %v", caller, err)
		}
		if len(p.requested) != 1 || p.requested[0] != gcpAccountCerts {
			t.Fatalf("requested %v", p.requested)
		}
	})

	refused := []struct {
		name    string
		token   func(t *testing.T) string
		message string
	}{
		{"a token that is not a JWT", func(*testing.T) string { return "not-a-jwt" }, "Invalid GCP IAM token"},
		{"a token without a key id", func(t *testing.T) string { return s.sign(t, "", claims(nil)) }, "Invalid GCP IAM token"},
		{"a subject that is not a service account", func(t *testing.T) string {
			return s.sign(t, "kid-1", claims(jwt.MapClaims{"sub": "attacker@example.com/../x"}))
		}, "Invalid service account identifier"},
		{"a key the service account does not publish", func(t *testing.T) string { return s.sign(t, "kid-9", claims(nil)) },
			"No matching signing key found for the GCP IAM token"},
		{"another key under a published key id", func(t *testing.T) string { return newSigner(t).sign(t, "kid-1", claims(nil)) },
			"Invalid GCP IAM token signature"},
		{"a token minted for another identity", func(t *testing.T) string { return s.sign(t, "kid-1", claims(jwt.MapClaims{"aud": "identity-2"})) },
			"Invalid audience in GCP IAM Token"},
	}
	for _, tc := range refused {
		t.Run("refuses "+tc.name, func(t *testing.T) {
			p := newProvider(t)
			_, err := (&GCP{HTTP: p.client()}).VerifyToken(t.Context(), models.GCPAuthTypeIAM, gcpAudience, tc.token(t))
			assertAPIError(t, err, http.StatusUnauthorized, "UnauthorizedError", tc.message)
		})
	}

	t.Run("a subject that is not a service account is refused before any request is made", func(t *testing.T) {
		p := newProvider(t)
		_, _ = (&GCP{HTTP: p.client()}).VerifyToken(t.Context(), models.GCPAuthTypeIAM, gcpAudience,
			s.sign(t, "kid-1", claims(jwt.MapClaims{"sub": "attacker@example.com"})))
		if len(p.requested) != 0 {
			t.Fatalf("requested %v", p.requested)
		}
	})

	t.Run("an unknown auth type is a bad request", func(t *testing.T) {
		_, err := (&GCP{HTTP: newProvider(t).client()}).VerifyToken(t.Context(), models.GCPAuthType("other"), gcpAudience, "jwt")
		assertAPIError(t, err, http.StatusBadRequest, "BadRequest", "Invalid GCP Auth type")
	})
}
