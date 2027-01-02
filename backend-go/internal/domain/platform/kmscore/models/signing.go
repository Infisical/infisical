package models

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/x509"
	"encoding/pem"
	"errors"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// Signing keys are stored as PKCS#8 PEM, the format the TS backend generates,
// and public keys are returned as SPKI DER.

type classicalKeyShape struct {
	rsaBits int
	curve   elliptic.Curve
	ed25519 bool
	label   string
}

var classicalKeyShapes = map[string]classicalKeyShape{
	AlgorithmRSA2048:     {rsaBits: 2048, label: "an RSA 2048-bit key"},
	AlgorithmRSA4096:     {rsaBits: 4096, label: "an RSA 4096-bit key"},
	AlgorithmECCNISTP256: {curve: elliptic.P256(), label: "an EC P-256 key"},
	AlgorithmECCNISTP384: {curve: elliptic.P384(), label: "an EC P-384 key"},
	AlgorithmECCNISTP521: {curve: elliptic.P521(), label: "an EC P-521 key"},
	AlgorithmED25519:     {ed25519: true, label: "an Ed25519 key"},
}

func generateSigningKey(algorithm string) ([]byte, error) {
	if isPQCSignAlgorithm(algorithm) {
		return nil, notImplemented("Generating ML-DSA keys")
	}
	shape := classicalKeyShapes[algorithm]
	var key any
	var err error
	switch {
	case shape.ed25519:
		_, key, err = ed25519.GenerateKey(rand.Reader)
	case shape.rsaBits > 0:
		key, err = rsa.GenerateKey(rand.Reader, shape.rsaBits)
	default:
		key, err = ecdsa.GenerateKey(shape.curve, rand.Reader)
	}
	if err != nil {
		return nil, err
	}
	der, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, err
	}
	return pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: der}), nil
}

// parsePrivateKeyPEM accepts what Node's createPrivateKey accepts for a PEM:
// PKCS#8, and the PKCS#1 and SEC1 forms the PEM label names.
func parsePrivateKeyPEM(privateKeyPEM []byte) (crypto.Signer, error) {
	block, _ := pem.Decode(privateKeyPEM)
	if block == nil {
		return nil, errors.New("private key is not PEM encoded")
	}
	var key any
	var err error
	switch block.Type {
	case "RSA PRIVATE KEY":
		key, err = x509.ParsePKCS1PrivateKey(block.Bytes)
	case "EC PRIVATE KEY":
		key, err = x509.ParseECPrivateKey(block.Bytes)
	default:
		key, err = x509.ParsePKCS8PrivateKey(block.Bytes)
	}
	if err != nil {
		return nil, err
	}
	signer, ok := key.(crypto.Signer)
	if !ok {
		return nil, errors.New("private key cannot sign")
	}
	return signer, nil
}

func publicKeyFromPrivateKey(privateKeyPEM []byte, algorithm string) ([]byte, error) {
	if isPQCSignAlgorithm(algorithm) {
		return nil, notImplemented("ML-DSA")
	}
	signer, err := parsePrivateKeyPEM(privateKeyPEM)
	if err != nil {
		return nil, err
	}
	return x509.MarshalPKIXPublicKey(signer.Public())
}

func privateKeyFormat(algorithm string) string {
	if classicalKeyShapes[algorithm].rsaBits > 0 {
		return "PKCS#8 or PKCS#1 PEM-encoded"
	}
	return "PKCS#8 PEM-encoded"
}

func assertImportedSigningKey(privateKeyPEM []byte, algorithm string) error {
	signer, err := parsePrivateKeyPEM(privateKeyPEM)
	if err != nil {
		return ruleViolation("Invalid private key material. Expected a %s private key.", privateKeyFormat(algorithm))
	}
	shape := classicalKeyShapes[algorithm]
	matches := false
	switch key := signer.(type) {
	case *rsa.PrivateKey:
		matches = shape.rsaBits > 0 && key.N.BitLen() == shape.rsaBits
	case *ecdsa.PrivateKey:
		matches = shape.curve != nil && key.Curve == shape.curve
	case ed25519.PrivateKey:
		matches = shape.ed25519
	}
	if !matches {
		return ruleViolation("Key material does not match the declared algorithm. Expected %s.", shape.label)
	}
	return nil
}

type signingParams struct {
	hash       crypto.Hash
	hashName   string
	pss        bool
	saltLength int
}

func signingParamsFor(algorithm SigningAlgorithm) (signingParams, error) {
	switch algorithm {
	case SigningRSASSAPSSSHA512:
		return signingParams{crypto.SHA512, "SHA512", true, sha512.Size}, nil
	case SigningRSASSAPSSSHA384:
		return signingParams{crypto.SHA384, "SHA384", true, sha512.Size384}, nil
	case SigningRSASSAPSSSHA256:
		return signingParams{crypto.SHA256, "SHA256", true, sha256.Size}, nil
	case SigningRSASSAPKCS1V15SHA512, SigningECDSASHA512:
		return signingParams{hash: crypto.SHA512, hashName: "SHA512"}, nil
	case SigningRSASSAPKCS1V15SHA384, SigningECDSASHA384:
		return signingParams{hash: crypto.SHA384, hashName: "SHA384"}, nil
	case SigningRSASSAPKCS1V15SHA256, SigningECDSASHA256:
		return signingParams{hash: crypto.SHA256, hashName: "SHA256"}, nil
	}
	return signingParams{}, errors.New("Unsupported signing algorithm: " + string(algorithm))
}

func assertSigningAlgorithmFits(keyAlgorithm string, signingAlgorithm SigningAlgorithm) error {
	for _, allowed := range SigningAlgorithmsFor(keyAlgorithm) {
		if allowed == signingAlgorithm {
			return nil
		}
	}
	return ruleViolation("KMS %s key cannot be used with %s signing algorithm", keyAlgorithm, signingAlgorithm)
}

func digest(params signingParams, data []byte) []byte {
	h := params.hash.New()
	h.Write(data)
	return h.Sum(nil)
}

func signWithKey(keyAlgorithm string, privateKeyPEM, data []byte, signingAlgorithm SigningAlgorithm, isDigest bool) ([]byte, error) {
	if err := assertSigningAlgorithmFits(keyAlgorithm, signingAlgorithm); err != nil {
		return nil, err
	}
	if isPQCSignAlgorithm(keyAlgorithm) {
		if isDigest {
			return nil, ruleViolation("ML-DSA does not support digested input")
		}
		return nil, notImplemented("ML-DSA signing")
	}
	if keyAlgorithm == AlgorithmED25519 {
		if isDigest {
			return nil, ruleViolation("ED25519 does not support digested input")
		}
		signer, err := parsePrivateKeyPEM(privateKeyPEM)
		if err != nil {
			return nil, err
		}
		return signer.Sign(rand.Reader, data, crypto.Hash(0))
	}
	params, err := signingParamsFor(signingAlgorithm)
	if err != nil {
		return nil, err
	}
	if isDigest && params.pss {
		return nil, ruleViolation("RSA PSS does not support digested input")
	}
	signer, err := parsePrivateKeyPEM(privateKeyPEM)
	if err != nil {
		return nil, err
	}
	hashed := data
	if isDigest {
		if len(data) != params.hash.Size() {
			family := "ECC"
			if strings.HasPrefix(keyAlgorithm, "RSA") {
				family = "RSA"
			}
			return nil, ruleViolation("Failed to sign %s digest with %s due to signing error. Ensure that your digest is hashed with %s.",
				family, signingAlgorithm, params.hashName)
		}
	} else {
		hashed = digest(params, data)
	}
	var opts crypto.SignerOpts = params.hash
	if params.pss {
		opts = &rsa.PSSOptions{SaltLength: params.saltLength, Hash: params.hash}
	}
	return signer.Sign(rand.Reader, hashed, opts)
}

// verifyWithKey answers false for anything that is not a refusal of the
// request itself (a malformed signature, a key that does not parse), as the TS
// backend does.
func verifyWithKey(keyAlgorithm string, privateKeyPEM, data, signature []byte, signingAlgorithm SigningAlgorithm, isDigest bool) (bool, error) {
	if err := assertSigningAlgorithmFits(keyAlgorithm, signingAlgorithm); err != nil {
		return false, err
	}
	if isPQCSignAlgorithm(keyAlgorithm) {
		if isDigest {
			return false, ruleViolation("ML-DSA does not support digested input")
		}
		return false, notImplemented("ML-DSA verification")
	}
	signer, err := parsePrivateKeyPEM(privateKeyPEM)
	if err != nil {
		return false, err
	}
	if keyAlgorithm == AlgorithmED25519 {
		if isDigest {
			return false, ruleViolation("ED25519 does not support digested input")
		}
		public, ok := signer.Public().(ed25519.PublicKey)
		return ok && ed25519.Verify(public, data, signature), nil
	}
	params, err := signingParamsFor(signingAlgorithm)
	if err != nil {
		return false, nil //nolint:nilerr // an unknown algorithm verifies as false, see above
	}
	if isDigest && params.pss {
		return false, ruleViolation("RSA PSS does not support digested input")
	}
	hashed := data
	if !isDigest {
		hashed = digest(params, data)
	}
	switch public := signer.Public().(type) {
	case *rsa.PublicKey:
		if params.pss {
			return rsa.VerifyPSS(public, params.hash, hashed, signature, &rsa.PSSOptions{SaltLength: params.saltLength, Hash: params.hash}) == nil, nil
		}
		return rsa.VerifyPKCS1v15(public, params.hash, hashed, signature) == nil, nil
	case *ecdsa.PublicKey:
		return ecdsa.VerifyASN1(public, hashed, signature), nil
	}
	return false, nil
}

// IsNotImplemented reports whether err is the 501 this package returns for an unported algorithm.
func IsNotImplemented(err error) bool {
	var e *errutil.Error
	return errors.As(err, &e) && e.Status == 501
}
