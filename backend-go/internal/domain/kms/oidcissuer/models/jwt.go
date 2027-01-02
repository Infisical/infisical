package models

import (
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"errors"
	"math/big"
)

// ErrNotRSA reports an issuer key that is not an RSA key.
var ErrNotRSA = errors.New("The OIDC issuer signing key isn't an RSA key.") //nolint:staticcheck // the TS message

// JWK is a published issuer key. Its kid is the RFC 7638 thumbprint of the key.
type JWK struct {
	Kty string `json:"kty"`
	N   string `json:"n"`
	E   string `json:"e"`
	Kid string `json:"kid"`
	Alg string `json:"alg"`
	Use string `json:"use"`
}

// JWKS is the issuer's published key set.
type JWKS struct {
	Keys []JWK `json:"keys"`
}

// NewJWK builds the JWK of an RSA public key in SPKI DER form.
func NewJWK(spkiDER []byte) (JWK, error) {
	parsed, err := x509.ParsePKIXPublicKey(spkiDER)
	if err != nil {
		return JWK{}, err
	}
	publicKey, isRSA := parsed.(*rsa.PublicKey)
	if !isRSA {
		return JWK{}, ErrNotRSA
	}
	n := base64.RawURLEncoding.EncodeToString(publicKey.N.Bytes())
	e := base64.RawURLEncoding.EncodeToString(big.NewInt(int64(publicKey.E)).Bytes())
	// RFC 7638: the required members in lexicographic order, no whitespace.
	thumbprint := sha256.Sum256([]byte(`{"e":"` + e + `","kty":"RSA","n":"` + n + `"}`))
	return JWK{
		Kty: "RSA", N: n, E: e, Kid: base64.RawURLEncoding.EncodeToString(thumbprint[:]), Alg: SigningAlgorithm, Use: "sig",
	}, nil
}

// Claims are the claims of an issued token. Discovery's claims_supported lists every one of them.
type Claims struct {
	Issuer    string `json:"iss"`
	Subject   string `json:"sub"`
	Audience  string `json:"aud"`
	IssuedAt  int64  `json:"iat"`
	NotBefore int64  `json:"nbf"`
	ExpiresAt int64  `json:"exp"`
	ID        string `json:"jti"`
	// ProjectID lets a provider trust every connection in a project.
	ProjectID string `json:"project_id,omitempty"`
}

// ClaimsSupported is discovery's claims_supported.
var ClaimsSupported = []string{"iss", "sub", "aud", "exp", "iat", "nbf", "jti", "project_id"}

// SignJWT encodes claims as a compact RS256 token signed by sign, which receives the signing input.
func SignJWT(kid string, claims any, sign func(signingInput []byte) ([]byte, error)) (string, error) {
	header, err := json.Marshal(struct {
		Alg string `json:"alg"`
		Typ string `json:"typ"`
		Kid string `json:"kid"`
	}{SigningAlgorithm, "JWT", kid})
	if err != nil {
		return "", err
	}
	payload, err := json.Marshal(claims)
	if err != nil {
		return "", err
	}
	signingInput := base64.RawURLEncoding.EncodeToString(header) + "." + base64.RawURLEncoding.EncodeToString(payload)
	signature, err := sign([]byte(signingInput))
	if err != nil {
		return "", err
	}
	return signingInput + "." + base64.RawURLEncoding.EncodeToString(signature), nil
}
