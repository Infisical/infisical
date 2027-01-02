package sign

import (
	"crypto/ecdh"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/rsa"
	"crypto/x509"
	"encoding/base64"
	"fmt"
	"math/big"

	"github.com/infisical/api/internal/platform/errutil"
)

// PublicJWK is a public signing key as a JSON Web Key. Field order is the
// order the API has always serialized them in.
type PublicJWK struct {
	KeyType   string `json:"kty"`
	Use       string `json:"use,omitempty"`
	KeyID     string `json:"kid,omitempty"`
	Algorithm string `json:"alg,omitempty"`
	N         string `json:"n,omitempty"`
	E         string `json:"e,omitempty"`
	Curve     string `json:"crv,omitempty"`
	X         string `json:"x,omitempty"`
	Y         string `json:"y,omitempty"`
}

// RSA keys sign with RS* or PS*, so their JWK carries no alg and the verifier
// takes it from the token header.
var jwsAlgorithms = map[KeyAlgorithm]string{ECCP256: "ES256", ECCP384: "ES384", ECCP521: "ES512", Ed25519: "EdDSA"}

// HasJWK reports whether keys of this type can be published as a JWK. ML-DSA
// has no registered JWK representation, so verifiers could not read one.
func HasJWK(algorithm KeyAlgorithm) bool {
	return isRSA(algorithm) || isECC(algorithm) || algorithm == Ed25519
}

func b64url(b []byte) string { return base64.RawURLEncoding.EncodeToString(b) }

func errNoJWK(keyType string) error {
	return errutil.BadRequest("Keys of type '%s' can't be represented as a JWK. Use an RSA, ECC or ED25519 key.", keyType)
}

// PublicJWKParams returns only the key parameters of an SPKI DER public key,
// leaving use, kid and alg for the caller to set.
func PublicJWKParams(publicKey []byte) (PublicJWK, error) {
	key, err := x509.ParsePKIXPublicKey(publicKey)
	if err != nil {
		return PublicJWK{}, errNoJWK("unknown")
	}

	switch k := key.(type) {
	case *rsa.PublicKey:
		return PublicJWK{KeyType: "RSA", N: b64url(k.N.Bytes()), E: b64url(big.NewInt(int64(k.E)).Bytes())}, nil
	case *ecdsa.PublicKey:
		// 0x04 || X || Y, both coordinates padded to the field size.
		point, err := k.Bytes()
		if err != nil {
			return PublicJWK{}, fmt.Errorf("encoding EC public key: %w", err)
		}
		size := (len(point) - 1) / 2
		return PublicJWK{
			KeyType: "EC",
			Curve:   k.Curve.Params().Name,
			X:       b64url(point[1 : 1+size]),
			Y:       b64url(point[1+size:]),
		}, nil
	case ed25519.PublicKey:
		return PublicJWK{KeyType: "OKP", Curve: "Ed25519", X: b64url(k)}, nil
	case *ecdh.PublicKey:
		if k.Curve() == ecdh.X25519() {
			return PublicJWK{KeyType: "OKP", Curve: "X25519", X: b64url(k.Bytes())}, nil
		}
		return PublicJWK{}, errNoJWK("unknown")
	default:
		return PublicJWK{}, errNoJWK("unknown")
	}
}

// NewPublicJWK returns the JWK a verifier uses to check signatures made by
// the key identified by kid.
func NewPublicJWK(publicKey []byte, algorithm KeyAlgorithm, kid string) (PublicJWK, error) {
	jwk, err := PublicJWKParams(publicKey)
	if err != nil {
		return PublicJWK{}, err
	}
	jwk.Use = "sig"
	jwk.KeyID = kid
	jwk.Algorithm = jwsAlgorithms[algorithm]
	return jwk, nil
}
