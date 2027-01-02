package models

import (
	"slices"
	"strings"

	"github.com/infisical/api/internal/platform/errutil"
)

// KeyUsage is what a KMS key may be used for. It decides which algorithms fit.
type KeyUsage string

const (
	KeyUsageEncryptDecrypt         KeyUsage = "encrypt-decrypt"
	KeyUsageSignVerify             KeyUsage = "sign-verify"
	KeyUsageGenerateVerifyMac      KeyUsage = "generate-verify-mac"
	KeyUsageEncapsulateDecapsulate KeyUsage = "encapsulate-decapsulate"
)

// Key algorithms, stored in internal_kms.encryptionAlgorithm.
const (
	AlgorithmAES256GCM = "aes-256-gcm"
	AlgorithmAES128GCM = "aes-128-gcm"

	AlgorithmRSA2048     = "RSA_2048"
	AlgorithmRSA4096     = "RSA_4096"
	AlgorithmECCNISTP256 = "ECC_NIST_P256"
	AlgorithmECCNISTP384 = "ECC_NIST_P384"
	AlgorithmECCNISTP521 = "ECC_NIST_P521"
	AlgorithmED25519     = "ED25519"
	AlgorithmMLDSA44     = "ML_DSA_44"
	AlgorithmMLDSA65     = "ML_DSA_65"
	AlgorithmMLDSA87     = "ML_DSA_87"

	AlgorithmHMACSHA1   = "HMAC_SHA_1"
	AlgorithmHMACSHA224 = "HMAC_SHA_224"
	AlgorithmHMACSHA256 = "HMAC_SHA_256"
	AlgorithmHMACSHA384 = "HMAC_SHA_384"
	AlgorithmHMACSHA512 = "HMAC_SHA_512"

	AlgorithmMLKEM512  = "ML_KEM_512"
	AlgorithmMLKEM768  = "ML_KEM_768"
	AlgorithmMLKEM1024 = "ML_KEM_1024"
)

// SigningAlgorithm is chosen per sign or verify call; the key algorithm decides which ones fit.
type SigningAlgorithm string

const (
	SigningRSASSAPSSSHA512      SigningAlgorithm = "RSASSA_PSS_SHA_512"
	SigningRSASSAPSSSHA384      SigningAlgorithm = "RSASSA_PSS_SHA_384"
	SigningRSASSAPSSSHA256      SigningAlgorithm = "RSASSA_PSS_SHA_256"
	SigningRSASSAPKCS1V15SHA512 SigningAlgorithm = "RSASSA_PKCS1_V1_5_SHA_512"
	SigningRSASSAPKCS1V15SHA384 SigningAlgorithm = "RSASSA_PKCS1_V1_5_SHA_384"
	SigningRSASSAPKCS1V15SHA256 SigningAlgorithm = "RSASSA_PKCS1_V1_5_SHA_256"
	SigningECDSASHA512          SigningAlgorithm = "ECDSA_SHA_512"
	SigningECDSASHA384          SigningAlgorithm = "ECDSA_SHA_384"
	SigningECDSASHA256          SigningAlgorithm = "ECDSA_SHA_256"
	SigningED25519              SigningAlgorithm = "ED25519"
	SigningMLDSA44              SigningAlgorithm = "ML_DSA_44"
	SigningMLDSA65              SigningAlgorithm = "ML_DSA_65"
	SigningMLDSA87              SigningAlgorithm = "ML_DSA_87"
)

var (
	symmetricAlgorithms  = []string{AlgorithmAES256GCM, AlgorithmAES128GCM}
	asymmetricAlgorithms = []string{
		AlgorithmRSA2048, AlgorithmRSA4096, AlgorithmECCNISTP256, AlgorithmECCNISTP384, AlgorithmECCNISTP521,
		AlgorithmED25519, AlgorithmMLDSA44, AlgorithmMLDSA65, AlgorithmMLDSA87,
	}
	hmacAlgorithms = []string{
		AlgorithmHMACSHA1, AlgorithmHMACSHA224, AlgorithmHMACSHA256, AlgorithmHMACSHA384, AlgorithmHMACSHA512,
	}
	kemAlgorithms = []string{AlgorithmMLKEM512, AlgorithmMLKEM768, AlgorithmMLKEM1024}
)

func isPQCSignAlgorithm(algorithm string) bool { return strings.HasPrefix(algorithm, "ML_DSA") }

// SigningAlgorithmsFor lists the signing algorithms a key algorithm accepts.
func SigningAlgorithmsFor(keyAlgorithm string) []SigningAlgorithm {
	switch {
	case strings.HasPrefix(keyAlgorithm, "RSA"):
		return []SigningAlgorithm{
			SigningRSASSAPSSSHA512, SigningRSASSAPSSSHA384, SigningRSASSAPSSSHA256,
			SigningRSASSAPKCS1V15SHA512, SigningRSASSAPKCS1V15SHA384, SigningRSASSAPKCS1V15SHA256,
		}
	case strings.HasPrefix(keyAlgorithm, "ECC"):
		return []SigningAlgorithm{SigningECDSASHA512, SigningECDSASHA384, SigningECDSASHA256}
	case keyAlgorithm == AlgorithmED25519 || isPQCSignAlgorithm(keyAlgorithm):
		return []SigningAlgorithm{SigningAlgorithm(keyAlgorithm)}
	}
	return nil
}

// AssertAlgorithmFits refuses an algorithm that does not belong to the usage.
// When allowed is given, it also refuses a key whose usage is not the
// operation the caller needs; that check runs first, so an external key asked
// to sign says it is the wrong kind of key, not that it has no material.
func AssertAlgorithmFits(usage KeyUsage, algorithm string, allowed ...KeyUsage) error {
	if len(allowed) > 0 && !slices.Contains(allowed, usage) {
		names := make([]string, len(allowed))
		for i, a := range allowed {
			names[i] = string(a)
		}
		return ruleViolation("Unsupported key type, expected %s but got %s", strings.Join(names, " or "), usage)
	}
	switch usage {
	case KeyUsageEncryptDecrypt:
		if !slices.Contains(symmetricAlgorithms, algorithm) {
			return ruleViolation("Unsupported encryption algorithm for encrypt/decrypt key: %s", algorithm)
		}
	case KeyUsageSignVerify:
		if !slices.Contains(asymmetricAlgorithms, algorithm) {
			return ruleViolation("Unsupported sign/verify algorithm for sign/verify key: %s", algorithm)
		}
	case KeyUsageGenerateVerifyMac:
		if !slices.Contains(hmacAlgorithms, algorithm) {
			return ruleViolation("Unsupported HMAC algorithm for generate/verify MAC key: %s", algorithm)
		}
	case KeyUsageEncapsulateDecapsulate:
		if !slices.Contains(kemAlgorithms, algorithm) {
			return ruleViolation("Unsupported KEM algorithm for encapsulate/decapsulate key: %s", algorithm)
		}
	default:
		return ruleViolation("Unsupported key type: %s", usage)
	}
	return nil
}

// notImplemented marks the post-quantum algorithms the Go standard library does not provide: ML-DSA, ML-KEM-512
// and ML-KEM private keys stored without their seed.
func notImplemented(what string) *errutil.Error {
	return errutil.InternalServer("%s is not implemented in the Go backend yet", what).WithStatus(501).WithName("NotImplemented")
}
