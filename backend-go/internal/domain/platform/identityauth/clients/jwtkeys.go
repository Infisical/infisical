package clients

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/tls"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"encoding/pem"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"math/big"
	"net"
	"net/http"
	"net/url"
	"strings"
	"time"

	"github.com/golang-jwt/jwt/v5"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
)

const (
	maxJWKSBytes = 1 << 20
	jwksTimeout  = 10 * time.Second
)

// JWTKeys verifies the tokens of JWT Auth against a JWKS endpoint or configured public keys. Its
// refusals carry the messages the jsonwebtoken library gave, which clients have always seen.
type JWTKeys struct {
	// HTTP reaches JWKS endpoints that present a publicly trusted certificate.
	HTTP *http.Client
	// Dial opens the connections of endpoints with a configured CA certificate. It is the egress
	// policy's dialer, so those endpoints get the same address check.
	Dial   func(ctx context.Context, network, address string) (net.Conn, error)
	Logger *slog.Logger
}

type jsonWebKey struct {
	KeyType string `json:"kty"`
	Use     string `json:"use"`
	KeyID   string `json:"kid"`
	N       string `json:"n"`
	E       string `json:"e"`
	Curve   string `json:"crv"`
	X       string `json:"x"`
	Y       string `json:"y"`
}

var errSigningKeyNotFound = errors.New("signing key not found")

func (k *jsonWebKey) publicKey() (crypto.PublicKey, error) {
	decode := func(value string) (*big.Int, error) {
		raw, err := base64.RawURLEncoding.DecodeString(strings.TrimRight(value, "="))
		if err != nil {
			return nil, err
		}
		return new(big.Int).SetBytes(raw), nil
	}
	switch k.KeyType {
	case "RSA":
		n, err := decode(k.N)
		if err != nil {
			return nil, err
		}
		e, err := decode(k.E)
		if err != nil {
			return nil, err
		}
		return &rsa.PublicKey{N: n, E: int(e.Int64())}, nil
	case "EC":
		curves := map[string]elliptic.Curve{"P-256": elliptic.P256(), "P-384": elliptic.P384(), "P-521": elliptic.P521()}
		curve, ok := curves[k.Curve]
		if !ok {
			return nil, fmt.Errorf("unsupported curve %q", k.Curve)
		}
		x, err := decode(k.X)
		if err != nil {
			return nil, err
		}
		y, err := decode(k.Y)
		if err != nil {
			return nil, err
		}
		return &ecdsa.PublicKey{Curve: curve, X: x, Y: y}, nil
	}
	return nil, fmt.Errorf("unsupported key type %q", k.KeyType)
}

func (c *JWTKeys) httpClient(caCert string) (*http.Client, error) {
	if caCert == "" {
		return c.HTTP, nil
	}
	roots := x509.NewCertPool()
	if !roots.AppendCertsFromPEM([]byte(caCert)) {
		return nil, errors.New("the configured CA certificate is not a PEM certificate")
	}
	return &http.Client{
		Timeout: jwksTimeout,
		Transport: &http.Transport{
			Proxy: nil, DialContext: c.Dial, TLSHandshakeTimeout: jwksTimeout,
			TLSClientConfig: &tls.Config{RootCAs: roots, MinVersion: tls.VersionTLS12},
		},
	}, nil
}

// signingKeys fetches the JWKS and returns its signing keys.
func (c *JWTKeys) signingKeys(ctx context.Context, jwksURL, caCert string) ([]jsonWebKey, error) {
	var set struct {
		Keys []jsonWebKey `json:"keys"`
	}
	if err := c.getJSON(ctx, jwksURL, caCert, &set); err != nil {
		return nil, err
	}
	signing := []jsonWebKey{}
	for i := range set.Keys {
		key := &set.Keys[i]
		if (key.Use == "sig" || key.Use == "") && (key.KeyType == "RSA" || key.KeyType == "EC" || key.KeyType == "OKP") {
			signing = append(signing, *key)
		}
	}
	if len(signing) == 0 {
		return nil, errors.New("The JWKS endpoint did not contain any signing keys") //nolint:staticcheck // the message matches the TS backend
	}
	return signing, nil
}

// getJSON reads a JSON document from a provider endpoint, trusting only caCert when one is set.
func (c *JWTKeys) getJSON(ctx context.Context, endpoint, caCert string, into any) error {
	client, err := c.httpClient(caCert)
	if err != nil {
		return err
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodGet, endpoint, http.NoBody)
	if err != nil {
		return err
	}
	res, err := client.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close() //nolint:errcheck // nothing to do about a failed close
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return fmt.Errorf("Request failed with status code %d", res.StatusCode) //nolint:staticcheck // the message matches the TS backend
	}
	return json.NewDecoder(io.LimitReader(res.Body, maxJWKSBytes)).Decode(into)
}

// signingKey picks the signing key with the token's key id out of the JWKS, or the first signing
// key when the token names none.
func (c *JWTKeys) signingKey(ctx context.Context, jwksURL, caCert, keyID string) (crypto.PublicKey, error) {
	signing, err := c.signingKeys(ctx, jwksURL, caCert)
	if err != nil {
		return nil, err
	}
	for i := range signing {
		if keyID == "" || signing[i].KeyID == keyID {
			return signing[i].publicKey()
		}
	}
	return nil, errSigningKeyNotFound
}

// sanitizedURL drops the credentials, query and fragment a JWKS URL can carry before it is logged.
func sanitizedURL(raw string) string {
	parsed, err := url.Parse(raw)
	if err != nil {
		return "[invalid url]"
	}
	return parsed.Scheme + "://" + parsed.Host + parsed.Path
}

func (c *JWTKeys) VerifyWithJWKS(ctx context.Context, identityID, jwksURL, caCert, token string) (map[string]any, error) {
	unverified, _, err := jwt.NewParser().ParseUnverified(token, jwt.MapClaims{})
	if err != nil {
		return nil, &service.JWTRefusal{ReasonCode: "invalid_jwt", Message: "Invalid JWT"}
	}
	keyID, _ := unverified.Header["kid"].(string) //nolint:errcheck // a missing or mistyped value reads as empty
	key, err := c.signingKey(ctx, jwksURL, caCert, keyID)
	if errors.Is(err, errSigningKeyNotFound) {
		return nil, &service.JWTRefusal{
			ReasonCode: "signing_key_not_found",
			Message:    fmt.Sprintf("Access denied: Unable to verify JWT signature. The signing key '%s' was not found in the configured JWKS.", keyID),
		}
	}
	if err != nil {
		// The fetch error can carry network details or the endpoint's response, and the login route
		// is unauthenticated, so the caller gets a fixed message.
		c.Logger.ErrorContext(ctx, "JWT auth signing key retrieval failed",
			slog.String("errorMessage", err.Error()), slog.String("identityId", identityID),
			slog.String("jwksUrl", sanitizedURL(jwksURL)), slog.String("kid", keyID))
		return nil, &service.JWTRefusal{
			ReasonCode: "signing_key_retrieval_failed",
			Message:    "Access denied: Failed to retrieve the signing key from the configured JWKS endpoint.",
		}
	}
	claims, message := verifyWithKey(token, key)
	if message != "" {
		return nil, &service.JWTRefusal{ReasonCode: "jwt_verification_failed", Message: "Access denied: " + message}
	}
	return claims, nil
}

// VerifyWithKeys tries every key; the last one that verifies supplies the claims.
func (c *JWTKeys) VerifyWithKeys(publicKeys []string, token string) (map[string]any, error) {
	if _, _, err := jwt.NewParser().ParseUnverified(token, jwt.MapClaims{}); err != nil {
		return nil, &service.JWTRefusal{ReasonCode: "invalid_jwt", Message: "Invalid JWT"}
	}
	var verified map[string]any
	failures := []string{}
	for _, publicKey := range publicKeys {
		claims, message := verifyWithKey(token, keyOfPEM(publicKey))
		if message != "" {
			failures = append(failures, message)
			continue
		}
		verified = claims
	}
	if verified == nil {
		return nil, &service.JWTRefusal{
			ReasonCode: "jwt_verification_failed",
			Message:    "Access denied: JWT verification failed with all keys. Errors - " + strings.Join(failures, "; "),
		}
	}
	return verified, nil
}

// keyOfPEM reads a PEM public key or certificate. Anything else is an HMAC secret, as it was for
// the jsonwebtoken library.
func keyOfPEM(material string) any {
	block, _ := pem.Decode([]byte(material))
	if block == nil {
		return []byte(material)
	}
	if key, err := x509.ParsePKIXPublicKey(block.Bytes); err == nil {
		return key
	}
	if key, err := x509.ParsePKCS1PublicKey(block.Bytes); err == nil {
		return key
	}
	if cert, err := x509.ParseCertificate(block.Bytes); err == nil {
		return cert.PublicKey
	}
	return []byte(material)
}

// algorithmsOf are the algorithms a key may verify: a key never verifies a token signed with
// another key type's algorithm.
func algorithmsOf(key any) []string {
	switch key.(type) {
	case []byte:
		return []string{"HS256", "HS384", "HS512"}
	case *rsa.PublicKey:
		return []string{"RS256", "RS384", "RS512", "PS256", "PS384", "PS512"}
	case *ecdsa.PublicKey:
		return []string{"ES256", "ES384", "ES512"}
	}
	return nil
}

// verifyWithKey returns the claims, or the jsonwebtoken message for a token it refuses. The
// signature is checked first, then the not-before time, then the expiry.
func verifyWithKey(token string, key any) (claims map[string]any, refusal string) {
	return verifyWithKeyAndIssuer(token, key, "")
}

// verifyWithKeyAndIssuer also requires the iss claim to be issuer when one is given; it is the
// last check.
func verifyWithKeyAndIssuer(token string, key any, issuer string) (verified map[string]any, refusal string) {
	if parts := strings.Split(token, "."); len(parts) != 3 {
		return nil, "jwt malformed"
	} else if parts[2] == "" {
		return nil, "jwt signature is required"
	}
	claims := jwt.MapClaims{}
	_, err := jwt.NewParser(jwt.WithValidMethods(algorithmsOf(key))).ParseWithClaims(token, claims, func(*jwt.Token) (any, error) { return key, nil })
	switch {
	case err == nil:
		if tokenIssuer, _ := claims["iss"].(string); issuer != "" && tokenIssuer != issuer { //nolint:errcheck // a missing or mistyped value reads as empty
			return nil, "jwt issuer invalid. expected: " + issuer
		}
		return claims, ""
	case errors.Is(err, jwt.ErrTokenMalformed):
		return nil, "invalid token"
	case errors.Is(err, jwt.ErrTokenSignatureInvalid) && strings.Contains(err.Error(), "signing method"):
		return nil, "invalid algorithm"
	case errors.Is(err, jwt.ErrTokenSignatureInvalid), errors.Is(err, jwt.ErrTokenUnverifiable):
		return nil, "invalid signature"
	case errors.Is(err, jwt.ErrTokenNotValidYet):
		return nil, "jwt not active"
	case errors.Is(err, jwt.ErrTokenExpired):
		return nil, "jwt expired"
	}
	return nil, "invalid token"
}
