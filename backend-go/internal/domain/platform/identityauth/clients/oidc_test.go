package clients

import (
	"crypto/rand"
	"crypto/rsa"
	"encoding/base64"
	"encoding/json"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
)

// oidcTestProvider serves a discovery document and the JWKS it names.
type oidcTestProvider struct {
	server          *httptest.Server
	keys            []map[string]string
	discoveryStatus int
	jwksStatus      int
	omitJWKSURI     bool
}

func newOIDCTestProvider(t *testing.T) *oidcTestProvider {
	p := &oidcTestProvider{discoveryStatus: http.StatusOK, jwksStatus: http.StatusOK}
	p.server = httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		switch r.URL.Path {
		case "/.well-known/openid-configuration":
			w.WriteHeader(p.discoveryStatus)
			document := map[string]string{"issuer": p.server.URL}
			if !p.omitJWKSURI {
				document["jwks_uri"] = p.server.URL + "/jwks"
			}
			_ = json.NewEncoder(w).Encode(document)
		case "/jwks":
			w.WriteHeader(p.jwksStatus)
			_ = json.NewEncoder(w).Encode(map[string]any{"keys": p.keys})
		default:
			http.NotFound(w, r)
		}
	}))
	t.Cleanup(p.server.Close)
	return p
}

func (p *oidcTestProvider) publish(keyID string, key *rsa.PrivateKey) {
	jwk := map[string]string{
		"kty": "RSA", "use": "sig",
		"n": base64.RawURLEncoding.EncodeToString(key.N.Bytes()),
		"e": base64.RawURLEncoding.EncodeToString(big.NewInt(int64(key.E)).Bytes()),
	}
	if keyID != "" {
		jwk["kid"] = keyID
	}
	p.keys = append(p.keys, jwk)
}

func TestOIDCProviderVerify(t *testing.T) {
	current, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	previous, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	unpublished, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}

	setup := func(t *testing.T) (*oidcTestProvider, func(token string) (map[string]any, error)) {
		p := newOIDCTestProvider(t)
		p.publish("previous", previous)
		p.publish("current", current)
		verifier := &OIDCProvider{Keys: &JWTKeys{HTTP: p.server.Client(), Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}}
		return p, func(token string) (map[string]any, error) {
			return verifier.Verify(t.Context(), &service.OIDCVerifyInput{
				IdentityID: "identity", DiscoveryURL: p.server.URL, BoundIssuer: p.server.URL, Token: token,
			})
		}
	}
	token := func(t *testing.T, p *oidcTestProvider, key *rsa.PrivateKey, keyID string) string {
		return signedToken(t, jwt.SigningMethodRS256, key, keyID, jwt.MapClaims{"iss": p.server.URL, "sub": "svc"})
	}

	t.Run("a token signed with the key its kid names", func(t *testing.T) {
		p, verify := setup(t)
		claims, err := verify(token(t, p, current, "current"))
		if err != nil || claims["sub"] != "svc" {
			t.Fatalf("Verify = %v, %v", claims, err)
		}
	})

	t.Run("a discovery document that cannot be fetched", func(t *testing.T) {
		p, verify := setup(t)
		p.discoveryStatus = http.StatusInternalServerError
		_, err := verify(token(t, p, current, "current"))
		assertJWTRefusal(t, err, "discovery_document_fetch_failed",
			"Access denied: Failed to fetch OIDC discovery document from "+p.server.URL+". Request failed with status code 500")
	})

	t.Run("a discovery document without a jwks_uri", func(t *testing.T) {
		p, verify := setup(t)
		p.omitJWKSURI = true
		_, err := verify(token(t, p, current, "current"))
		assertJWTRefusal(t, err, "missing_jwks_uri",
			"Access denied: OIDC discovery document does not contain a jwks_uri. The identity provider may be misconfigured.")
	})

	t.Run("not a token", func(t *testing.T) {
		_, verify := setup(t)
		_, err := verify("not-a-token")
		assertJWTRefusal(t, err, "invalid_jwt", "Invalid JWT")
	})

	t.Run("a kid the provider does not list", func(t *testing.T) {
		p, verify := setup(t)
		_, err := verify(token(t, p, current, "rotated"))
		assertJWTRefusal(t, err, "signing_key_not_found",
			"Access denied: Unable to verify JWT signature. The signing key 'rotated' was not found in the OIDC provider's JWKS endpoint. This may indicate an invalid token or misconfigured OIDC provider.")
	})

	t.Run("a JWKS endpoint that fails", func(t *testing.T) {
		p, verify := setup(t)
		p.jwksStatus = http.StatusBadGateway
		_, err := verify(token(t, p, current, "current"))
		assertJWTRefusal(t, err, "signing_key_retrieval_failed",
			"Access denied: Failed to retrieve signing key from OIDC provider: Request failed with status code 502")
		_, err = verify(token(t, p, current, ""))
		assertJWTRefusal(t, err, "signing_keys_retrieval_failed",
			"Access denied: Failed to retrieve signing keys from OIDC provider: Request failed with status code 502")
	})

	t.Run("a token from another issuer", func(t *testing.T) {
		p, verify := setup(t)
		other := signedToken(t, jwt.SigningMethodRS256, current, "current", jwt.MapClaims{"iss": "https://other.example.com"})
		_, err := verify(other)
		assertJWTRefusal(t, err, "jwt_verification_failed", "Access denied: jwt issuer invalid. expected: "+p.server.URL)
	})

	t.Run("a token without a kid is tried against every key", func(t *testing.T) {
		p, verify := setup(t)
		claims, err := verify(token(t, p, current, ""))
		if err != nil || claims["sub"] != "svc" {
			t.Fatalf("Verify = %v, %v", claims, err)
		}
		_, err = verify(token(t, p, unpublished, ""))
		assertJWTRefusal(t, err, "jwt_verification_failed",
			"Access denied: Unable to verify JWT signature with any available signing key. invalid signature")
	})

	t.Run("a token without a kid when the provider lists more than ten keys", func(t *testing.T) {
		p, verify := setup(t)
		for i := range 9 {
			p.publish(fmt.Sprintf("extra-%d", i), previous)
		}
		_, err := verify(token(t, p, current, ""))
		assertJWTRefusal(t, err, "too_many_signing_keys",
			"Access denied: OIDC provider has 11 signing keys. Tokens must include 'kid' header when provider has more than 10 keys.")
		// The same provider still serves a token that names its key.
		if _, err := verify(token(t, p, current, "current")); err != nil {
			t.Fatalf("Verify with kid: %v", err)
		}
	})

	t.Run("a provider that lists no signing key", func(t *testing.T) {
		p, verify := setup(t)
		p.keys = nil
		_, err := verify(token(t, p, current, ""))
		var refusal *service.JWTRefusal
		if !asRefusal(err, &refusal) || refusal.ReasonCode != "signing_keys_retrieval_failed" ||
			!strings.HasPrefix(refusal.Message, "Access denied: Failed to retrieve signing keys from OIDC provider: ") {
			t.Fatalf("error = %v", err)
		}
	})
}

func asRefusal(err error, target **service.JWTRefusal) bool {
	refusal, ok := err.(*service.JWTRefusal)
	*target = refusal
	return ok
}
