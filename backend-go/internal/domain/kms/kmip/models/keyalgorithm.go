package models

import "slices"

// KeyAlgorithm is a certificate key type (CertKeyAlgorithm).
type KeyAlgorithm string

const (
	RSA2048   KeyAlgorithm = "RSA_2048"
	RSA3072   KeyAlgorithm = "RSA_3072"
	RSA4096   KeyAlgorithm = "RSA_4096"
	ECDSAP256 KeyAlgorithm = "EC_prime256v1"
	ECDSAP384 KeyAlgorithm = "EC_secp384r1"
	ECDSAP521 KeyAlgorithm = "EC_secp521r1"
	MLDSA44   KeyAlgorithm = "ML-DSA-44"
	MLDSA65   KeyAlgorithm = "ML-DSA-65"
	MLDSA87   KeyAlgorithm = "ML-DSA-87"
)

// DefaultCAKeyAlgorithm is what an organization's KMIP certificate authorities are created with.
const DefaultCAKeyAlgorithm = RSA2048

// KeyAlgorithms are the key types a KMIP certificate may use, in API enum order: every certificate
// key type except the composite ML-DSA ones.
var KeyAlgorithms = []KeyAlgorithm{
	RSA2048, RSA3072, RSA4096, ECDSAP256, ECDSAP384, ECDSAP521, MLDSA44, MLDSA65, MLDSA87,
	"SLH-DSA-SHA2-128f", "SLH-DSA-SHA2-128s", "SLH-DSA-SHA2-192f", "SLH-DSA-SHA2-192s",
	"SLH-DSA-SHA2-256f", "SLH-DSA-SHA2-256s", "SLH-DSA-SHAKE-128f", "SLH-DSA-SHAKE-128s",
	"SLH-DSA-SHAKE-192f", "SLH-DSA-SHAKE-192s", "SLH-DSA-SHAKE-256f", "SLH-DSA-SHAKE-256s",
}

var compositeKeyAlgorithms = []KeyAlgorithm{
	"MLDSA87-ECDSA-P384-SHA512", "MLDSA65-ECDSA-P256-SHA512", "MLDSA44-ECDSA-P256-SHA256",
	"MLDSA65-RSA3072-PSS-SHA512", "MLDSA65-Ed25519-SHA512", "MLDSA44-Ed25519-SHA512",
}

const CompositeKeyAlgorithmMessage = "KMIP certificates can't use composite ML-DSA keys. Choose an RSA, ECDSA or ML-DSA key algorithm."

func (a KeyAlgorithm) Valid() bool { return slices.Contains(KeyAlgorithms, a) }

// IsComposite reports whether the key pairs ML-DSA with a classical algorithm, which KMIP refuses.
func (a KeyAlgorithm) IsComposite() bool { return slices.Contains(compositeKeyAlgorithms, a) }

// IsClassical reports whether the key is RSA or ECDSA.
func (a KeyAlgorithm) IsClassical() bool {
	switch a {
	case RSA2048, RSA3072, RSA4096, ECDSAP256, ECDSAP384, ECDSAP521:
		return true
	default:
		return false
	}
}

// IsPostQuantum reports whether the key is ML-DSA or SLH-DSA.
func (a KeyAlgorithm) IsPostQuantum() bool { return a.Valid() && !a.IsClassical() }
