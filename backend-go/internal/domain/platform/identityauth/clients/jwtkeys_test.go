package clients

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"io"
	"log/slog"
	"math/big"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
)

func signedToken(t *testing.T, method jwt.SigningMethod, key any, keyID string, claims jwt.MapClaims) string {
	t.Helper()
	token := jwt.NewWithClaims(method, claims)
	if keyID != "" {
		token.Header["kid"] = keyID
	}
	signed, err := token.SignedString(key)
	if err != nil {
		t.Fatalf("SignedString: %v", err)
	}
	return signed
}

func publicKeyPEM(t *testing.T, key any) string {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(key)
	if err != nil {
		t.Fatalf("MarshalPKIXPublicKey: %v", err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "PUBLIC KEY", Bytes: der}))
}

func assertJWTRefusal(t *testing.T, err error, reason, message string) {
	t.Helper()
	var refusal *service.JWTRefusal
	if !errors.As(err, &refusal) || refusal.ReasonCode != reason || refusal.Message != message {
		t.Fatalf("error = %v, want %s %q", err, reason, message)
	}
}

func TestJWTKeysVerifyWithKeys(t *testing.T) {
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	otherRSA, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	ecKey, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	keys := &JWTKeys{Logger: slog.New(slog.NewTextHandler(io.Discard, nil))}
	hour := time.Now().Add(time.Hour).Unix()
	rsaToken := signedToken(t, jwt.SigningMethodRS256, rsaKey, "", jwt.MapClaims{"sub": "svc", "exp": hour, "n": 42})
	const prefix = "Access denied: JWT verification failed with all keys. Errors - "

	t.Run("the claims of a token one of the keys signed", func(t *testing.T) {
		claims, err := keys.VerifyWithKeys([]string{publicKeyPEM(t, &otherRSA.PublicKey), publicKeyPEM(t, &rsaKey.PublicKey)}, rsaToken)
		if err != nil || claims["sub"] != "svc" || claims["n"] != float64(42) {
			t.Fatalf("VerifyWithKeys = %v, %v", claims, err)
		}
	})
	t.Run("an EC key", func(t *testing.T) {
		token := signedToken(t, jwt.SigningMethodES256, ecKey, "", jwt.MapClaims{"sub": "svc"})
		if _, err := keys.VerifyWithKeys([]string{publicKeyPEM(t, &ecKey.PublicKey)}, token); err != nil {
			t.Fatalf("VerifyWithKeys: %v", err)
		}
	})
	t.Run("every key's failure is reported", func(t *testing.T) {
		_, err := keys.VerifyWithKeys([]string{publicKeyPEM(t, &otherRSA.PublicKey), publicKeyPEM(t, &ecKey.PublicKey)}, rsaToken)
		assertJWTRefusal(t, err, "jwt_verification_failed", prefix+"invalid signature; invalid algorithm")
	})
	t.Run("a public key is never an HMAC secret", func(t *testing.T) {
		publicKey := publicKeyPEM(t, &rsaKey.PublicKey)
		forged := signedToken(t, jwt.SigningMethodHS256, []byte(publicKey), "", jwt.MapClaims{"sub": "svc"})
		_, err := keys.VerifyWithKeys([]string{publicKey}, forged)
		assertJWTRefusal(t, err, "jwt_verification_failed", prefix+"invalid algorithm")
	})
	t.Run("an unsigned token", func(t *testing.T) {
		unsigned := signedToken(t, jwt.SigningMethodNone, jwt.UnsafeAllowNoneSignatureType, "", jwt.MapClaims{"sub": "svc"})
		_, err := keys.VerifyWithKeys([]string{publicKeyPEM(t, &rsaKey.PublicKey)}, unsigned)
		assertJWTRefusal(t, err, "jwt_verification_failed", prefix+"jwt signature is required")
	})
	t.Run("an expired token", func(t *testing.T) {
		token := signedToken(t, jwt.SigningMethodRS256, rsaKey, "", jwt.MapClaims{"exp": time.Now().Add(-time.Minute).Unix()})
		_, err := keys.VerifyWithKeys([]string{publicKeyPEM(t, &rsaKey.PublicKey)}, token)
		assertJWTRefusal(t, err, "jwt_verification_failed", prefix+"jwt expired")
	})
	t.Run("a token that is not valid yet", func(t *testing.T) {
		token := signedToken(t, jwt.SigningMethodRS256, rsaKey, "", jwt.MapClaims{"nbf": hour})
		_, err := keys.VerifyWithKeys([]string{publicKeyPEM(t, &rsaKey.PublicKey)}, token)
		assertJWTRefusal(t, err, "jwt_verification_failed", prefix+"jwt not active")
	})
	t.Run("a token issued in the future is accepted", func(t *testing.T) {
		token := signedToken(t, jwt.SigningMethodRS256, rsaKey, "", jwt.MapClaims{"iat": hour})
		if _, err := keys.VerifyWithKeys([]string{publicKeyPEM(t, &rsaKey.PublicKey)}, token); err != nil {
			t.Fatalf("VerifyWithKeys: %v", err)
		}
	})
	t.Run("something that is not a token", func(t *testing.T) {
		_, err := keys.VerifyWithKeys([]string{publicKeyPEM(t, &rsaKey.PublicKey)}, "not-a-token")
		assertJWTRefusal(t, err, "invalid_jwt", "Invalid JWT")
	})
}

func TestJWTKeysVerifyWithJWKS(t *testing.T) {
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	encode := func(n *big.Int) string { return base64.RawURLEncoding.EncodeToString(n.Bytes()) }
	status := http.StatusOK
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, _ *http.Request) {
		w.WriteHeader(status)
		_ = json.NewEncoder(w).Encode(map[string]any{"keys": []map[string]string{
			{"kty": "RSA", "use": "enc", "kid": "encryption", "n": encode(rsaKey.N), "e": "AQAB"},
			{"kty": "RSA", "use": "sig", "kid": "current", "n": encode(rsaKey.N), "e": "AQAB"},
		}})
	}))
	defer server.Close()
	var logs strings.Builder
	keys := &JWTKeys{HTTP: server.Client(), Logger: slog.New(slog.NewTextHandler(&logs, nil))}
	jwksURL := server.URL + "/jwks?token=secret"

	claims, err := keys.VerifyWithJWKS(t.Context(), "identity", jwksURL, "", signedToken(t, jwt.SigningMethodRS256, rsaKey, "current", jwt.MapClaims{"sub": "svc"}))
	if err != nil || claims["sub"] != "svc" {
		t.Fatalf("VerifyWithJWKS = %v, %v", claims, err)
	}

	_, err = keys.VerifyWithJWKS(t.Context(), "identity", jwksURL, "", signedToken(t, jwt.SigningMethodRS256, rsaKey, "rotated", jwt.MapClaims{}))
	assertJWTRefusal(t, err, "signing_key_not_found",
		"Access denied: Unable to verify JWT signature. The signing key 'rotated' was not found in the configured JWKS.")

	_, err = keys.VerifyWithJWKS(t.Context(), "identity", jwksURL, "", signedToken(t, jwt.SigningMethodRS256, rsaKey, "encryption", jwt.MapClaims{}))
	assertJWTRefusal(t, err, "signing_key_not_found",
		"Access denied: Unable to verify JWT signature. The signing key 'encryption' was not found in the configured JWKS.")

	other, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	_, err = keys.VerifyWithJWKS(t.Context(), "identity", jwksURL, "", signedToken(t, jwt.SigningMethodRS256, other, "current", jwt.MapClaims{}))
	assertJWTRefusal(t, err, "jwt_verification_failed", "Access denied: invalid signature")

	_, err = keys.VerifyWithJWKS(t.Context(), "identity", jwksURL, "", "not-a-token")
	assertJWTRefusal(t, err, "invalid_jwt", "Invalid JWT")

	// An endpoint failure answers a fixed message and logs the URL without its query.
	status = http.StatusInternalServerError
	_, err = keys.VerifyWithJWKS(t.Context(), "identity", jwksURL, "", signedToken(t, jwt.SigningMethodRS256, rsaKey, "current", jwt.MapClaims{}))
	assertJWTRefusal(t, err, "signing_key_retrieval_failed", "Access denied: Failed to retrieve the signing key from the configured JWKS endpoint.")
	if strings.Contains(logs.String(), "secret") || !strings.Contains(logs.String(), "/jwks") {
		t.Fatalf("log = %s", logs.String())
	}

	// A configured CA certificate is the only trust root, so it must be a certificate.
	_, err = keys.VerifyWithJWKS(t.Context(), "identity", jwksURL, "not a certificate", signedToken(t, jwt.SigningMethodRS256, rsaKey, "current", jwt.MapClaims{}))
	assertJWTRefusal(t, err, "signing_key_retrieval_failed", "Access denied: Failed to retrieve the signing key from the configured JWKS endpoint.")
}
