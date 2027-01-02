package pqc

import (
	"context"
	"encoding/asn1"
	"errors"
	"fmt"

	"github.com/infisical/api/internal/platform/crypto/pqcopenssl"
)

// Key is a post-quantum private or public key: its algorithm, its raw bytes,
// and the DER it is stored and exchanged as (PKCS#8 private, SPKI public).
type Key struct {
	Algorithm string
	Private   bool
	Raw       []byte
	DER       []byte
}

// NewKey builds a key from raw bytes, encoding the DER form.
func NewKey(algorithm string, raw []byte, private bool) (Key, error) {
	oid, ok := NameToOID(algorithm)
	if !ok {
		return Key{}, fmt.Errorf("Unknown PQC OID for %s", algorithm) //nolint:staticcheck // message matches the TS backend
	}
	encode := EncodeSPKI
	if private {
		encode = EncodePKCS8
	}
	der, err := encode(oid, raw)
	if err != nil {
		return Key{}, err
	}
	return Key{Algorithm: algorithm, Private: private, Raw: raw, DER: der}, nil
}

// rawKeyFromPKCS8 returns the private key bytes, unwrapping the second OCTET
// STRING that keys written by early releases carry. A raw key can itself
// start with 0x04, so the unwrap applies only when it parses and is shorter.
func rawKeyFromPKCS8(der []byte) ([]byte, error) {
	var info privateKeyInfo
	if _, err := asn1.Unmarshal(der, &info); err != nil {
		return nil, fmt.Errorf("parsing PKCS#8 private key: %w", err)
	}
	raw := info.PrivateKey
	if len(raw) > 0 && raw[0] == 0x04 {
		var inner []byte
		if rest, err := asn1.Unmarshal(raw, &inner); err == nil && len(rest) == 0 && len(inner) < len(raw) {
			return inner, nil
		}
	}
	return raw, nil
}

// AlgorithmFromDER names the PQC algorithm of an SPKI or PKCS#8 key by its OID.
func AlgorithmFromDER(der []byte) (string, bool) {
	if spki, err := parseSPKI(der); err == nil {
		return OIDToName(spki.Algorithm.Algorithm.String())
	}
	var info privateKeyInfo
	if _, err := asn1.Unmarshal(der, &info); err != nil {
		return "", false
	}
	return OIDToName(info.Algorithm.Algorithm.String())
}

var mldsaPrivateKeySizes = map[int]string{2560: MLDSA44, 4032: MLDSA65, 4896: MLDSA87}

// algorithmFromKeySize is a fallback for ML-DSA only: the SLH-DSA SHA2 and
// SHAKE families share key sizes, so they can only be told apart by OID.
func algorithmFromKeySize(size int, private bool) (string, bool) {
	if private {
		name, ok := mldsaPrivateKeySizes[size]
		return name, ok
	}
	for _, profile := range MLDSAProfiles {
		if profile.PublicKeyLength == size {
			return profile.Algorithm, true
		}
	}
	return "", false
}

// ImportPrivateKey reads a PKCS#8 key. The algorithm comes from the key's
// OID, then from its size, and only then from fallbackAlgorithm.
func ImportPrivateKey(der []byte, fallbackAlgorithm string) (Key, error) {
	detected, ok := AlgorithmFromDER(der)
	if ok && IsComposite(detected) {
		var info privateKeyInfo
		if _, err := asn1.Unmarshal(der, &info); err != nil {
			return Key{}, fmt.Errorf("parsing PKCS#8 private key: %w", err)
		}
		return Key{Algorithm: detected, Private: true, Raw: info.PrivateKey, DER: der}, nil
	}
	raw, err := rawKeyFromPKCS8(der)
	if err != nil {
		return Key{}, err
	}
	if !ok {
		if detected, ok = algorithmFromKeySize(len(raw), true); !ok {
			detected = fallbackAlgorithm
		}
	}
	return Key{Algorithm: detected, Private: true, Raw: raw, DER: der}, nil
}

// ImportPublicKey reads an SPKI key, resolving the algorithm as ImportPrivateKey does.
func ImportPublicKey(der []byte, fallbackAlgorithm string) (Key, error) {
	raw, err := RawKeyFromSPKI(der)
	if err != nil {
		return Key{}, fmt.Errorf("parsing SPKI public key: %w", err)
	}
	detected, ok := AlgorithmFromDER(der)
	if !ok {
		if detected, ok = algorithmFromKeySize(len(raw), false); !ok {
			detected = fallbackAlgorithm
		}
	}
	return Key{Algorithm: detected, Raw: raw, DER: der}, nil
}

// GenerateKey creates a key pair for any PQC algorithm.
func GenerateKey(ctx context.Context, algorithm string) (private, public Key, err error) {
	if c, ok := Combinations[algorithm]; ok {
		pair, err := c.GenerateKeyPair(ctx)
		if err != nil {
			return Key{}, Key{}, err
		}
		if private, err = NewKey(algorithm, pair.RawPrivateKey, true); err != nil {
			return Key{}, Key{}, err
		}
		public, err = NewKey(algorithm, pair.RawPublicKey, false)
		return private, public, err
	}

	privateDER, err := pqcopenssl.GenerateKey(ctx, algorithm)
	if err != nil {
		return Key{}, Key{}, err
	}
	rawPrivate, err := rawKeyFromPKCS8(privateDER)
	if err != nil {
		return Key{}, Key{}, err
	}
	publicDER, err := pqcopenssl.DerivePublicKey(ctx, privateDER)
	if err != nil {
		return Key{}, Key{}, err
	}
	rawPublic, err := RawKeyFromSPKI(publicDER)
	if err != nil {
		return Key{}, Key{}, err
	}
	return Key{Algorithm: algorithm, Private: true, Raw: rawPrivate, DER: privateDER},
		Key{Algorithm: algorithm, Raw: rawPublic, DER: publicDER}, nil
}

// Sign signs data with a private key.
func (k Key) Sign(ctx context.Context, data []byte) ([]byte, error) {
	if !k.Private {
		return nil, errors.New("cannot sign with a PQC public key")
	}
	if c, ok := Combinations[k.Algorithm]; ok {
		signer, err := c.NewSoftwareSigner(k.Raw)
		if err != nil {
			return nil, err
		}
		return c.Sign(ctx, data, signer)
	}
	return pqcopenssl.Sign(ctx, k.DER, data, "")
}

// Verify checks a signature with a public key. signatureAlgorithm is the
// algorithm the signature claims; one that differs from the key's never
// verifies.
func (k Key) Verify(ctx context.Context, signatureAlgorithm string, signature, data []byte) (bool, error) {
	if signatureAlgorithm != k.Algorithm {
		return false, nil
	}
	if c, ok := Combinations[k.Algorithm]; ok {
		return c.Verify(ctx, k.Raw, data, signature)
	}
	return pqcopenssl.Verify(ctx, k.DER, signature, data, "")
}

// PublicKeyFromSecret derives the public key of a raw private key.
func PublicKeyFromSecret(ctx context.Context, algorithm string, secretKey []byte) (Key, error) {
	oid, ok := NameToOID(algorithm)
	if !ok {
		return Key{}, fmt.Errorf("Unknown PQC algorithm: %s", algorithm) //nolint:staticcheck // message matches the TS backend
	}
	if c, ok := Combinations[algorithm]; ok {
		raw, err := c.DerivePublicKey(ctx, secretKey)
		if err != nil {
			return Key{}, err
		}
		return NewKey(algorithm, raw, false)
	}
	pkcs8, err := EncodePKCS8(oid, secretKey)
	if err != nil {
		return Key{}, err
	}
	spki, err := pqcopenssl.DerivePublicKey(ctx, pkcs8)
	if err != nil {
		return Key{}, err
	}
	raw, err := RawKeyFromSPKI(spki)
	if err != nil {
		return Key{}, err
	}
	return Key{Algorithm: algorithm, Raw: raw, DER: spki}, nil
}
