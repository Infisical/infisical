package models

import (
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"math/big"

	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// PublicJWK is one RFC 7517 public signing key. Field order is the order the TS backend serializes,
// which the JWKS ETag is computed over.
type PublicJWK struct {
	Kty string `json:"kty"`
	Use string `json:"use"`
	Kid string `json:"kid"`
	Alg string `json:"alg,omitempty"`
	N   string `json:"n,omitempty"`
	E   string `json:"e,omitempty"`
	Crv string `json:"crv,omitempty"`
	X   string `json:"x,omitempty"`
	Y   string `json:"y,omitempty"`
}

// JWKS is a JSON Web Key Set.
type JWKS struct {
	Keys []PublicJWK `json:"keys"`
}

// RSA keys sign with RS* or PS*, so their JWK leaves alg out and the verifier takes it from the token header.
var jwsAlgorithmByKeyAlgorithm = map[string]string{
	kmsmodels.AlgorithmECCNISTP256: "ES256",
	kmsmodels.AlgorithmECCNISTP384: "ES384",
	kmsmodels.AlgorithmECCNISTP521: "ES512",
	kmsmodels.AlgorithmED25519:     "EdDSA",
}

// NewPublicJWK builds the JWK of a SubjectPublicKeyInfo DER public key.
func NewPublicJWK(spkiDER []byte, keyAlgorithm, kid string) (*PublicJWK, error) {
	parsed, err := x509.ParsePKIXPublicKey(spkiDER)
	if err != nil {
		return nil, errutil.BadRequest("Keys of type 'unknown' can't be represented as a JWK. Use an RSA, ECC or ED25519 key.").WithErr(err)
	}
	b64 := base64.RawURLEncoding.EncodeToString
	jwk := &PublicJWK{Use: "sig", Kid: kid, Alg: jwsAlgorithmByKeyAlgorithm[keyAlgorithm]}
	switch pub := parsed.(type) {
	case *rsa.PublicKey:
		jwk.Kty, jwk.N, jwk.E = "RSA", b64(pub.N.Bytes()), b64(big.NewInt(int64(pub.E)).Bytes())
	case *ecdsa.PublicKey:
		size := (pub.Curve.Params().BitSize + 7) / 8
		jwk.Kty, jwk.Crv = "EC", pub.Curve.Params().Name
		jwk.X, jwk.Y = b64(pub.X.FillBytes(make([]byte, size))), b64(pub.Y.FillBytes(make([]byte, size)))
	case ed25519.PublicKey:
		jwk.Kty, jwk.Crv, jwk.X = "OKP", "Ed25519", b64(pub)
	default:
		return nil, errutil.BadRequest("Keys of type 'unknown' can't be represented as a JWK. Use an RSA, ECC or ED25519 key.")
	}
	return jwk, nil
}
