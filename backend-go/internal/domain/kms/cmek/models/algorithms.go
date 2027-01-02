package models

import (
	"slices"

	kmsmodels "github.com/infisical/api/internal/domain/platform/kmscore/models"
)

// Payload limits of the key operations, in decoded bytes.
const (
	MaxPayloadBytes = 1024 * 1024
	// AES-GCM ciphertext carries an IV, an auth tag and a version blob on top of the plaintext, so the
	// decrypt limit exceeds the encrypt limit or a maximum-size encrypt's output could not be decrypted.
	MaxCiphertextBytes    = MaxPayloadBytes + 1024
	MaxSignatureBytes     = 8192
	MaxMacBytes           = 1024
	MaxKemCiphertextBytes = 1568
	// A wrapped key is a 2-byte header, the KEM ciphertext, a 12-byte IV, a 16-byte auth tag and the plaintext.
	MaxKemWrappedKeyBytes = 2 + MaxKemCiphertextBytes + 12 + 16 + kmsmodels.MaxKemWrapPlaintextBytes
)

// AlgorithmsFor lists the key algorithms a usage accepts, in the order the API documents them.
func AlgorithmsFor(usage kmsmodels.KeyUsage) []string {
	switch usage {
	case kmsmodels.KeyUsageEncryptDecrypt:
		return []string{kmsmodels.AlgorithmAES256GCM, kmsmodels.AlgorithmAES128GCM}
	case kmsmodels.KeyUsageSignVerify:
		return []string{
			kmsmodels.AlgorithmRSA2048, kmsmodels.AlgorithmRSA4096, kmsmodels.AlgorithmECCNISTP256,
			kmsmodels.AlgorithmECCNISTP384, kmsmodels.AlgorithmECCNISTP521, kmsmodels.AlgorithmED25519,
			kmsmodels.AlgorithmMLDSA44, kmsmodels.AlgorithmMLDSA65, kmsmodels.AlgorithmMLDSA87,
		}
	case kmsmodels.KeyUsageGenerateVerifyMac:
		return []string{
			kmsmodels.AlgorithmHMACSHA1, kmsmodels.AlgorithmHMACSHA224, kmsmodels.AlgorithmHMACSHA256,
			kmsmodels.AlgorithmHMACSHA384, kmsmodels.AlgorithmHMACSHA512,
		}
	case kmsmodels.KeyUsageEncapsulateDecapsulate:
		return []string{kmsmodels.AlgorithmMLKEM512, kmsmodels.AlgorithmMLKEM768, kmsmodels.AlgorithmMLKEM1024}
	}
	return nil
}

// KeyUsages are the usages a customer-managed key can have.
var KeyUsages = []kmsmodels.KeyUsage{
	kmsmodels.KeyUsageEncryptDecrypt, kmsmodels.KeyUsageSignVerify,
	kmsmodels.KeyUsageGenerateVerifyMac, kmsmodels.KeyUsageEncapsulateDecapsulate,
}

// IsKeyAlgorithm reports whether any usage accepts the algorithm.
func IsKeyAlgorithm(algorithm string) bool {
	return slices.ContainsFunc(KeyUsages, func(usage kmsmodels.KeyUsage) bool {
		return slices.Contains(AlgorithmsFor(usage), algorithm)
	})
}
