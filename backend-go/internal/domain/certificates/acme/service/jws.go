package service

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/sha512"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"hash"
	"math/big"

	"github.com/infisical/api/internal/domain/certificates/acme/models"
)

// FlattenedJWS is the flattened JSON serialization every ACME POST carries (RFC 8555 section 6.2).
type FlattenedJWS struct {
	Protected string `json:"protected"`
	Payload   string `json:"payload"`
	Signature string `json:"signature"`
}

// protectedHeader keeps alg, nonce and url as pointers: an absent field and an empty one fail with
// different messages.
type protectedHeader struct {
	Alg   *string         `json:"alg"`
	Nonce *string         `json:"nonce"`
	URL   *string         `json:"url"`
	KID   string          `json:"kid"`
	JWK   json.RawMessage `json:"jwk"`
}

func (h protectedHeader) alg() string {
	if h.Alg == nil {
		return ""
	}
	return *h.Alg
}

var b64 = base64.RawURLEncoding

var errFailedToVerify = models.Malformed("Failed to verify JWS payload")

// verifyJWS checks the signature with the key keyFor returns for the header, in the order jose's
// flattenedVerify does: the header must decode, keyFor runs before the signature is checked, and
// only a signature mismatch is a badPublicKey.
func verifyJWS(jws FlattenedJWS, keyFor func(protectedHeader) ([]byte, error)) (protectedHeader, []byte, error) {
	var header protectedHeader
	rawHeader, err := b64.DecodeString(jws.Protected)
	if err != nil || json.Unmarshal(rawHeader, &header) != nil {
		return header, nil, errFailedToVerify
	}
	jwk, err := keyFor(header)
	if err != nil {
		return header, nil, err
	}
	key, err := parseJWK(jwk)
	if err != nil {
		return header, nil, errFailedToVerify
	}
	signature, err := b64.DecodeString(jws.Signature)
	if err != nil {
		return header, nil, errFailedToVerify
	}
	payload, err := b64.DecodeString(jws.Payload)
	if err != nil {
		return header, nil, errFailedToVerify
	}
	ok, err := verifySignature(header.alg(), key, []byte(jws.Protected+"."+jws.Payload), signature)
	if err != nil {
		return header, nil, errFailedToVerify
	}
	if !ok {
		return header, nil, models.BadPublicKey("Invalid JWS payload")
	}
	return header, payload, nil
}

type jsonWebKey struct {
	Kty string `json:"kty"`
	Crv string `json:"crv"`
	X   string `json:"x"`
	Y   string `json:"y"`
	N   string `json:"n"`
	E   string `json:"e"`
}

func parseJWK(raw []byte) (crypto.PublicKey, error) {
	var k jsonWebKey
	if err := json.Unmarshal(raw, &k); err != nil {
		return nil, err
	}
	switch k.Kty {
	case "RSA":
		n, err1 := b64.DecodeString(k.N)
		e, err2 := b64.DecodeString(k.E)
		if err1 != nil || err2 != nil || len(n) == 0 || len(e) == 0 || len(e) > 4 {
			return nil, errors.New("invalid RSA JWK")
		}
		return &rsa.PublicKey{N: new(big.Int).SetBytes(n), E: int(new(big.Int).SetBytes(e).Int64())}, nil
	case "EC":
		var curve elliptic.Curve
		switch k.Crv {
		case "P-256":
			curve = elliptic.P256()
		case "P-384":
			curve = elliptic.P384()
		case "P-521":
			curve = elliptic.P521()
		default:
			return nil, fmt.Errorf("unsupported curve %q", k.Crv)
		}
		x, err1 := b64.DecodeString(k.X)
		y, err2 := b64.DecodeString(k.Y)
		size := (curve.Params().BitSize + 7) / 8
		if err1 != nil || err2 != nil || len(x) != size || len(y) != size {
			return nil, errors.New("invalid EC JWK")
		}
		point := append([]byte{4}, append(x, y...)...)
		return ecdsa.ParseUncompressedPublicKey(curve, point)
	case "OKP":
		x, err := b64.DecodeString(k.X)
		if k.Crv != "Ed25519" || err != nil || len(x) != ed25519.PublicKeySize {
			return nil, errors.New("invalid OKP JWK")
		}
		return ed25519.PublicKey(x), nil
	default:
		return nil, fmt.Errorf("unsupported kty %q", k.Kty)
	}
}

func verifySignature(alg string, key crypto.PublicKey, signingInput, signature []byte) (bool, error) {
	switch alg {
	case "RS256", "RS384", "RS512", "PS256", "PS384", "PS512":
		pub, ok := key.(*rsa.PublicKey)
		if !ok {
			return false, errors.New("key does not match alg")
		}
		h, digest := digestFor(alg[2:], signingInput)
		if alg[0] == 'P' {
			return rsa.VerifyPSS(pub, h, digest, signature, &rsa.PSSOptions{SaltLength: rsa.PSSSaltLengthEqualsHash}) == nil, nil
		}
		return rsa.VerifyPKCS1v15(pub, h, digest, signature) == nil, nil
	case "ES256", "ES384", "ES512":
		pub, ok := key.(*ecdsa.PublicKey)
		if !ok || pub.Curve != curveFor(alg) {
			return false, errors.New("key does not match alg")
		}
		_, digest := digestFor(alg[2:], signingInput)
		size := (pub.Curve.Params().BitSize + 7) / 8
		if len(signature) != 2*size {
			return false, nil
		}
		r, s := new(big.Int).SetBytes(signature[:size]), new(big.Int).SetBytes(signature[size:])
		return ecdsa.Verify(pub, digest, r, s), nil
	case "EdDSA", "Ed25519":
		pub, ok := key.(ed25519.PublicKey)
		if !ok {
			return false, errors.New("key does not match alg")
		}
		return ed25519.Verify(pub, signingInput, signature), nil
	default:
		return false, fmt.Errorf("unsupported alg %q", alg)
	}
}

func curveFor(alg string) elliptic.Curve {
	switch alg {
	case "ES256":
		return elliptic.P256()
	case "ES384":
		return elliptic.P384()
	default:
		return elliptic.P521()
	}
}

func digestFor(bits string, data []byte) (crypto.Hash, []byte) {
	var h crypto.Hash
	switch bits {
	case "384":
		h = crypto.SHA384
	case "512":
		h = crypto.SHA512
	default:
		h = crypto.SHA256
	}
	d := h.New()
	d.Write(data)
	return h, d.Sum(nil)
}

// JWKThumbprint is the RFC 7638 SHA-256 thumbprint, base64url without padding.
func JWKThumbprint(raw []byte) (string, error) {
	var k jsonWebKey
	if err := json.Unmarshal(raw, &k); err != nil {
		return "", err
	}
	var canonical string
	switch k.Kty {
	case "RSA":
		canonical = fmt.Sprintf(`{"e":%q,"kty":"RSA","n":%q}`, k.E, k.N)
	case "EC":
		canonical = fmt.Sprintf(`{"crv":%q,"kty":"EC","x":%q,"y":%q}`, k.Crv, k.X, k.Y)
	case "OKP":
		canonical = fmt.Sprintf(`{"crv":%q,"kty":"OKP","x":%q}`, k.Crv, k.X)
	default:
		return "", fmt.Errorf("unsupported kty %q", k.Kty)
	}
	sum := sha256.Sum256([]byte(canonical))
	return b64.EncodeToString(sum[:]), nil
}

// verifyHMAC checks an external account binding signature (HS256/HS384/HS512).
func verifyHMAC(alg string, secret, signingInput, signature []byte) (bool, error) {
	var newHash func() hash.Hash
	switch alg {
	case "HS256":
		newHash = sha256.New
	case "HS384":
		newHash = sha512.New384
	case "HS512":
		newHash = sha512.New
	default:
		return false, fmt.Errorf("unsupported alg %q", alg)
	}
	mac := hmac.New(newHash, secret)
	mac.Write(signingInput)
	return hmac.Equal(mac.Sum(nil), signature), nil
}
