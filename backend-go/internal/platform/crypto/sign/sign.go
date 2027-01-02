// Package sign generates asymmetric KMS keys and signs and verifies with them.
//
// Key formats are fixed by what is already stored: classical private keys are
// PKCS#8 PEM, ML-DSA private keys are PKCS#8 DER (as the PQC OpenSSL binary
// emits them), and every public key is SPKI DER.
package sign

import (
	"context"
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"fmt"
	"slices"
	"strings"

	"github.com/infisical/api/internal/platform/crypto/pqcopenssl"
	"github.com/infisical/api/internal/platform/errutil"
)

// KeyAlgorithm identifies a key type.
type KeyAlgorithm string

const (
	RSA2048 KeyAlgorithm = "RSA_2048"
	RSA4096 KeyAlgorithm = "RSA_4096"
	ECCP256 KeyAlgorithm = "ECC_NIST_P256"
	ECCP384 KeyAlgorithm = "ECC_NIST_P384"
	ECCP521 KeyAlgorithm = "ECC_NIST_P521"
	Ed25519 KeyAlgorithm = "ED25519"
	MLDSA44 KeyAlgorithm = "ML_DSA_44"
	MLDSA65 KeyAlgorithm = "ML_DSA_65"
	MLDSA87 KeyAlgorithm = "ML_DSA_87"
)

// KeyAlgorithms lists every key type in API enum order.
var KeyAlgorithms = []KeyAlgorithm{RSA2048, RSA4096, ECCP256, ECCP384, ECCP521, Ed25519, MLDSA44, MLDSA65, MLDSA87}

// SigningAlgorithm identifies a signature scheme.
type SigningAlgorithm string

const (
	RSAPSSSHA512   SigningAlgorithm = "RSASSA_PSS_SHA_512"
	RSAPSSSHA384   SigningAlgorithm = "RSASSA_PSS_SHA_384"
	RSAPSSSHA256   SigningAlgorithm = "RSASSA_PSS_SHA_256"
	RSAPKCS1SHA512 SigningAlgorithm = "RSASSA_PKCS1_V1_5_SHA_512"
	RSAPKCS1SHA384 SigningAlgorithm = "RSASSA_PKCS1_V1_5_SHA_384"
	RSAPKCS1SHA256 SigningAlgorithm = "RSASSA_PKCS1_V1_5_SHA_256"
	ECDSASHA512    SigningAlgorithm = "ECDSA_SHA_512"
	ECDSASHA384    SigningAlgorithm = "ECDSA_SHA_384"
	ECDSASHA256    SigningAlgorithm = "ECDSA_SHA_256"
	SignEd25519    SigningAlgorithm = "ED25519"
	SignMLDSA44    SigningAlgorithm = "ML_DSA_44"
	SignMLDSA65    SigningAlgorithm = "ML_DSA_65"
	SignMLDSA87    SigningAlgorithm = "ML_DSA_87"
)

var (
	rsaSigningAlgorithms   = []SigningAlgorithm{RSAPSSSHA512, RSAPSSSHA384, RSAPSSSHA256, RSAPKCS1SHA512, RSAPKCS1SHA384, RSAPKCS1SHA256}
	ecdsaSigningAlgorithms = []SigningAlgorithm{ECDSASHA512, ECDSASHA384, ECDSASHA256}
)

func IsPQC(algorithm KeyAlgorithm) bool {
	return strings.HasPrefix(string(algorithm), "ML_DSA")
}

func isRSA(algorithm KeyAlgorithm) bool { return strings.HasPrefix(string(algorithm), "RSA") }
func isECC(algorithm KeyAlgorithm) bool { return strings.HasPrefix(string(algorithm), "ECC") }

// SigningAlgorithmsFor lists the schemes a key type may sign with. Ed25519
// and ML-DSA keys have exactly one, named after the key type.
func SigningAlgorithmsFor(algorithm KeyAlgorithm) []SigningAlgorithm {
	switch {
	case isRSA(algorithm):
		return slices.Clone(rsaSigningAlgorithms)
	case isECC(algorithm):
		return slices.Clone(ecdsaSigningAlgorithms)
	case algorithm == Ed25519 || IsPQC(algorithm):
		return []SigningAlgorithm{SigningAlgorithm(algorithm)}
	default:
		return nil
	}
}

// opensslNames maps ML-DSA key types to the PQC OpenSSL algorithm name.
var opensslNames = map[KeyAlgorithm]string{MLDSA44: "ML-DSA-44", MLDSA65: "ML-DSA-65", MLDSA87: "ML-DSA-87"}

// OpenSSLName returns the PQC OpenSSL name of an ML-DSA key type.
func OpenSSLName(algorithm KeyAlgorithm) (string, bool) {
	name, ok := opensslNames[algorithm]
	return name, ok
}

type scheme struct {
	hash crypto.Hash
	pss  bool
}

func schemeFor(algorithm SigningAlgorithm) (scheme, error) {
	switch algorithm {
	case RSAPSSSHA512:
		return scheme{hash: crypto.SHA512, pss: true}, nil
	case RSAPSSSHA384:
		return scheme{hash: crypto.SHA384, pss: true}, nil
	case RSAPSSSHA256:
		return scheme{hash: crypto.SHA256, pss: true}, nil
	case RSAPKCS1SHA512, ECDSASHA512:
		return scheme{hash: crypto.SHA512}, nil
	case RSAPKCS1SHA384, ECDSASHA384:
		return scheme{hash: crypto.SHA384}, nil
	case RSAPKCS1SHA256, ECDSASHA256:
		return scheme{hash: crypto.SHA256}, nil
	default:
		return scheme{}, fmt.Errorf("Unsupported signing algorithm: %s", algorithm) //nolint:staticcheck // message matches the TS backend
	}
}

func hashName(h crypto.Hash) string {
	switch h {
	case crypto.SHA512:
		return "SHA512"
	case crypto.SHA384:
		return "SHA384"
	default:
		return "SHA256"
	}
}

// Service signs and verifies with keys of one type.
type Service struct {
	algorithm KeyAlgorithm
}

func New(algorithm KeyAlgorithm) *Service {
	return &Service{algorithm: algorithm}
}

func (s *Service) checkSigningAlgorithm(signingAlgorithm SigningAlgorithm) error {
	if !slices.Contains(SigningAlgorithmsFor(s.algorithm), signingAlgorithm) {
		return errutil.BadRequest("KMS %s key cannot be used with %s signing algorithm", string(s.algorithm), string(signingAlgorithm))
	}
	return nil
}

// Sign signs data, or with isDigest a digest the caller already computed.
// Only RSA PKCS#1 v1.5 and ECDSA accept a digest.
func (s *Service) Sign(ctx context.Context, data, privateKey []byte, signingAlgorithm SigningAlgorithm, isDigest bool) ([]byte, error) {
	if err := s.checkSigningAlgorithm(signingAlgorithm); err != nil {
		return nil, err
	}

	if IsPQC(s.algorithm) {
		if isDigest {
			return nil, errutil.BadRequest("ML-DSA does not support digested input")
		}
		return pqcopenssl.Sign(ctx, privateKey, data, "")
	}

	if s.algorithm == Ed25519 {
		if isDigest {
			return nil, errutil.BadRequest("ED25519 does not support digested input")
		}
		key, err := parsePrivateKeyPEM(privateKey)
		if err != nil {
			return nil, err
		}
		edKey, ok := key.(ed25519.PrivateKey)
		if !ok {
			return nil, fmt.Errorf("private key is %T, not Ed25519", key)
		}
		return ed25519.Sign(edKey, data), nil
	}

	params, err := schemeFor(signingAlgorithm)
	if err != nil {
		return nil, err
	}
	if isDigest && params.pss {
		return nil, errutil.BadRequest("RSA PSS does not support digested input")
	}

	key, err := parsePrivateKeyPEM(privateKey)
	if isDigest {
		family := "RSA"
		if isECC(s.algorithm) {
			family = "ECC"
		}
		digestErr := errutil.BadRequest(
			"Failed to sign %s digest with %s due to signing error. Ensure that your digest is hashed with %s.",
			family, string(signingAlgorithm), hashName(params.hash),
		)
		if err != nil {
			return nil, digestErr.WithErr(err)
		}
		if len(data) != params.hash.Size() {
			return nil, digestErr
		}
		signature, err := signDigest(key, params, data)
		if err != nil {
			return nil, digestErr.WithErr(err)
		}
		return signature, nil
	}
	if err != nil {
		return nil, err
	}

	hasher := params.hash.New()
	hasher.Write(data)
	return signDigest(key, params, hasher.Sum(nil))
}

func signDigest(key crypto.PrivateKey, params scheme, digest []byte) ([]byte, error) {
	switch k := key.(type) {
	case *rsa.PrivateKey:
		if params.pss {
			return rsa.SignPSS(rand.Reader, k, params.hash, digest, &rsa.PSSOptions{SaltLength: params.hash.Size()})
		}
		return rsa.SignPKCS1v15(rand.Reader, k, params.hash, digest)
	case *ecdsa.PrivateKey:
		return ecdsa.SignASN1(rand.Reader, k, digest)
	default:
		return nil, fmt.Errorf("unsupported private key type for signing: %T", key)
	}
}

// Verify reports whether signature is valid. Misuse (wrong scheme for the key
// type, digest input where unsupported) is a 400; a malformed key or
// signature is simply not valid. ML-DSA is the exception: a failure of the
// PQC binary is returned as an error so an outage is not read as a forgery.
func (s *Service) Verify(ctx context.Context, data, signature, publicKey []byte, signingAlgorithm SigningAlgorithm, isDigest bool) (bool, error) {
	if err := s.checkSigningAlgorithm(signingAlgorithm); err != nil {
		return false, err
	}

	if IsPQC(s.algorithm) {
		if isDigest {
			return false, errutil.BadRequest("ML-DSA does not support digested input")
		}
		return pqcopenssl.Verify(ctx, publicKey, signature, data, "")
	}

	if s.algorithm == Ed25519 {
		if isDigest {
			return false, errutil.BadRequest("ED25519 does not support digested input")
		}
		key, err := x509.ParsePKIXPublicKey(publicKey)
		if err != nil {
			return false, nil //nolint:nilerr // a key or algorithm that cannot be read makes the signature invalid, not the call
		}
		edKey, ok := key.(ed25519.PublicKey)
		return ok && ed25519.Verify(edKey, data, signature), nil
	}

	params, err := schemeFor(signingAlgorithm)
	if err != nil {
		return false, nil //nolint:nilerr // a key or algorithm that cannot be read makes the signature invalid, not the call
	}
	if isDigest && params.pss {
		return false, errutil.BadRequest("RSA PSS does not support digested input")
	}

	key, err := x509.ParsePKIXPublicKey(publicKey)
	if err != nil {
		return false, nil //nolint:nilerr // a key or algorithm that cannot be read makes the signature invalid, not the call
	}

	digest := data
	if !isDigest {
		hasher := params.hash.New()
		hasher.Write(data)
		digest = hasher.Sum(nil)
	} else if len(digest) != params.hash.Size() {
		return false, nil
	}

	switch k := key.(type) {
	case *rsa.PublicKey:
		if params.pss {
			return rsa.VerifyPSS(k, params.hash, digest, signature, &rsa.PSSOptions{SaltLength: params.hash.Size()}) == nil, nil
		}
		return rsa.VerifyPKCS1v15(k, params.hash, digest, signature) == nil, nil
	case *ecdsa.PublicKey:
		return ecdsa.VerifyASN1(k, digest, signature), nil
	default:
		return false, nil
	}
}

// GeneratePrivateKey returns a new private key: PKCS#8 PEM, or PKCS#8 DER for ML-DSA.
func (s *Service) GeneratePrivateKey(ctx context.Context) ([]byte, error) {
	var (
		key crypto.PrivateKey
		err error
	)
	switch s.algorithm {
	case MLDSA44, MLDSA65, MLDSA87:
		return pqcopenssl.GenerateKey(ctx, opensslNames[s.algorithm])
	case Ed25519:
		_, key, err = ed25519.GenerateKey(rand.Reader)
	case RSA2048:
		key, err = rsa.GenerateKey(rand.Reader, 2048)
	case RSA4096:
		key, err = rsa.GenerateKey(rand.Reader, 4096)
	case ECCP256:
		key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	case ECCP384:
		key, err = ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	case ECCP521:
		key, err = ecdsa.GenerateKey(elliptic.P521(), rand.Reader)
	default:
		return nil, fmt.Errorf("Unsupported EC curve: %s", s.algorithm) //nolint:staticcheck // message matches the TS backend
	}
	if err != nil {
		return nil, fmt.Errorf("generating %s key: %w", s.algorithm, err)
	}

	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, fmt.Errorf("marshaling private key to PKCS#8: %w", err)
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), nil
}

// PublicKey returns the SPKI DER public key of a private key.
func (s *Service) PublicKey(ctx context.Context, privateKey []byte) ([]byte, error) {
	if IsPQC(s.algorithm) {
		return pqcopenssl.DerivePublicKey(ctx, privateKey)
	}

	key, err := parsePrivateKeyPEM(privateKey)
	if err != nil {
		return nil, err
	}
	signer, ok := key.(crypto.Signer)
	if !ok {
		return nil, fmt.Errorf("unsupported private key type: %T", key)
	}
	der, err := x509.MarshalPKIXPublicKey(signer.Public())
	if err != nil {
		return nil, fmt.Errorf("marshaling public key to DER: %w", err)
	}
	return der, nil
}

func parsePrivateKeyPEM(pemData []byte) (crypto.PrivateKey, error) {
	block, _ := pem.Decode(pemData)
	if block == nil {
		return nil, errors.New("no PEM block found in private key")
	}
	key, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parsing PKCS#8 private key: %w", err)
	}
	return key, nil
}
