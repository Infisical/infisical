package pqc

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/asn1"
	"errors"
	"fmt"
)

// Signer signs the to-be-signed bytes of a certificate or certificate request
// and names the signature algorithm to record next to the signature.
// Key is the post-quantum Signer; ClassicalSigner wraps RSA, ECDSA and Ed25519
// keys so a classical CA can issue for a post-quantum subject key, which
// crypto/x509 cannot encode.
type Signer interface {
	signatureAlgorithm() (algorithmIdentifier, error)
	Sign(ctx context.Context, data []byte) ([]byte, error)
}

func (k Key) signatureAlgorithm() (algorithmIdentifier, error) {
	if !k.Private {
		return algorithmIdentifier{}, errors.New("cannot sign with a PQC public key")
	}
	oid, ok := NameToOID(k.Algorithm)
	if !ok {
		return algorithmIdentifier{}, fmt.Errorf("Unknown PQC algorithm: %s", k.Algorithm) //nolint:staticcheck // message matches the TS backend
	}
	algorithm, err := parseOID(oid)
	if err != nil {
		return algorithmIdentifier{}, err
	}
	return algorithmIdentifier{Algorithm: algorithm}, nil
}

// ClassicalSigner signs with a classical private key (in memory, or held by
// a KMS or HSM behind crypto.Signer).
type ClassicalSigner struct {
	Key       crypto.Signer
	Algorithm x509.SignatureAlgorithm
}

type classicalSignature struct {
	algorithm x509.SignatureAlgorithm
	oid       asn1.ObjectIdentifier
	hash      crypto.Hash
	pss       bool
	// RFC 4055 requires NULL parameters for RSA PKCS#1 v1.5 and RFC 5758
	// requires none for ECDSA; RFC 8410 requires none for Ed25519.
	nullParameters bool
}

var (
	oidRSAPSS = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 10}
	oidMGF1   = asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 8}

	hashOIDs = map[crypto.Hash]asn1.ObjectIdentifier{
		crypto.SHA256: {2, 16, 840, 1, 101, 3, 4, 2, 1},
		crypto.SHA384: {2, 16, 840, 1, 101, 3, 4, 2, 2},
		crypto.SHA512: {2, 16, 840, 1, 101, 3, 4, 2, 3},
	}

	classicalSignatures = []classicalSignature{
		{algorithm: x509.SHA256WithRSA, oid: asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 11}, hash: crypto.SHA256, nullParameters: true},
		{algorithm: x509.SHA384WithRSA, oid: asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 12}, hash: crypto.SHA384, nullParameters: true},
		{algorithm: x509.SHA512WithRSA, oid: asn1.ObjectIdentifier{1, 2, 840, 113549, 1, 1, 13}, hash: crypto.SHA512, nullParameters: true},
		{algorithm: x509.SHA256WithRSAPSS, oid: oidRSAPSS, hash: crypto.SHA256, pss: true},
		{algorithm: x509.SHA384WithRSAPSS, oid: oidRSAPSS, hash: crypto.SHA384, pss: true},
		{algorithm: x509.SHA512WithRSAPSS, oid: oidRSAPSS, hash: crypto.SHA512, pss: true},
		{algorithm: x509.ECDSAWithSHA256, oid: asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 3, 2}, hash: crypto.SHA256},
		{algorithm: x509.ECDSAWithSHA384, oid: asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 3, 3}, hash: crypto.SHA384},
		{algorithm: x509.ECDSAWithSHA512, oid: asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 3, 4}, hash: crypto.SHA512},
		{algorithm: x509.PureEd25519, oid: asn1.ObjectIdentifier{1, 3, 101, 112}},
	}
)

// RSASSA-PSS-params (RFC 4055): the hash, MGF1 over the same hash, and a
// salt as long as the digest. The trailer field keeps its default.
type pssParameters struct {
	Hash       algorithmIdentifier `asn1:"explicit,tag:0"`
	MGF        algorithmIdentifier `asn1:"explicit,tag:1"`
	SaltLength int                 `asn1:"explicit,tag:2"`
}

func (s classicalSignature) identifier() (algorithmIdentifier, error) {
	switch {
	case s.nullParameters:
		return algorithmIdentifier{Algorithm: s.oid, Parameters: asn1.NullRawValue}, nil
	case !s.pss:
		return algorithmIdentifier{Algorithm: s.oid}, nil
	}
	hash := algorithmIdentifier{Algorithm: hashOIDs[s.hash], Parameters: asn1.NullRawValue}
	hashDER, err := asn1.Marshal(hash)
	if err != nil {
		return algorithmIdentifier{}, err
	}
	parameters, err := asn1.Marshal(pssParameters{
		Hash:       hash,
		MGF:        algorithmIdentifier{Algorithm: oidMGF1, Parameters: asn1.RawValue{FullBytes: hashDER}},
		SaltLength: s.hash.Size(),
	})
	if err != nil {
		return algorithmIdentifier{}, err
	}
	return algorithmIdentifier{Algorithm: s.oid, Parameters: asn1.RawValue{FullBytes: parameters}}, nil
}

func classicalSignatureFor(algorithm x509.SignatureAlgorithm) (classicalSignature, error) {
	for _, s := range classicalSignatures {
		if s.algorithm == algorithm {
			return s, nil
		}
	}
	return classicalSignature{}, fmt.Errorf("unsupported signature algorithm %s", algorithm)
}

// classicalSignatureFromIdentifier resolves the algorithm a certificate
// claims. RSA-PSS is told apart by its parameters, which must be exactly the
// ones this package writes.
func classicalSignatureFromIdentifier(id *algorithmIdentifier) (classicalSignature, bool) {
	for _, s := range classicalSignatures {
		if !s.oid.Equal(id.Algorithm) {
			continue
		}
		if !s.pss {
			return s, true
		}
		want, err := s.identifier()
		if err == nil && bytes.Equal(want.Parameters.FullBytes, id.Parameters.FullBytes) {
			return s, true
		}
	}
	return classicalSignature{}, false
}

func (s ClassicalSigner) signatureAlgorithm() (algorithmIdentifier, error) {
	signature, err := classicalSignatureFor(s.Algorithm)
	if err != nil {
		return algorithmIdentifier{}, err
	}
	return signature.identifier()
}

func (s ClassicalSigner) Sign(_ context.Context, data []byte) ([]byte, error) {
	if s.Key == nil {
		return nil, errors.New("classical signer has no private key")
	}
	signature, err := classicalSignatureFor(s.Algorithm)
	if err != nil {
		return nil, err
	}
	if signature.hash == 0 {
		return s.Key.Sign(rand.Reader, data, crypto.Hash(0))
	}
	var options crypto.SignerOpts = signature.hash
	if signature.pss {
		options = &rsa.PSSOptions{SaltLength: rsa.PSSSaltLengthEqualsHash, Hash: signature.hash}
	}
	return s.Key.Sign(rand.Reader, digest(signature.hash, data), options)
}

// verifySignature checks a signature made under the claimed algorithm with
// the private half of publicKeySPKI. The claimed algorithm must be the key's
// own kind: a post-quantum signature never verifies under a classical key,
// nor a classical one under a post-quantum key.
func verifySignature(ctx context.Context, claimed *algorithmIdentifier, signed, signature, publicKeySPKI []byte) (bool, error) {
	keyAlgorithm, keyIsPQC := SPKIAlgorithm(publicKeySPKI)
	claimedName, claimedIsPQC := OIDToName(claimed.Algorithm.String())
	if keyIsPQC {
		key, err := ImportPublicKey(publicKeySPKI, keyAlgorithm)
		if err != nil {
			return false, err
		}
		if !claimedIsPQC {
			return false, nil
		}
		return key.Verify(ctx, claimedName, signature, signed)
	}

	publicKey, err := x509.ParsePKIXPublicKey(publicKeySPKI)
	if err != nil {
		return false, fmt.Errorf("parsing SPKI public key: %w", err)
	}
	if claimedIsPQC {
		return false, nil
	}
	classical, ok := classicalSignatureFromIdentifier(claimed)
	if !ok {
		return false, fmt.Errorf("unsupported signature algorithm %s", claimed.Algorithm)
	}
	// crypto/x509 exposes signature checking only as a method of the issuing certificate.
	issuer := &x509.Certificate{PublicKey: publicKey}
	return issuer.CheckSignature(classical.algorithm, signed, signature) == nil, nil
}
