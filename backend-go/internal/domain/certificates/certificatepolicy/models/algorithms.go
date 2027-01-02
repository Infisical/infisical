package models

import "strings"

// TODO(port): certificates-core. The algorithm vocabulary belongs to certificate-common; import it from there once ported.

var keyAlgorithms = []string{
	"RSA_2048", "RSA_3072", "RSA_4096", "EC_prime256v1", "EC_secp384r1", "EC_secp521r1",
	"ML-DSA-44", "ML-DSA-65", "ML-DSA-87",
	"SLH-DSA-SHA2-128f", "SLH-DSA-SHA2-128s", "SLH-DSA-SHA2-192f", "SLH-DSA-SHA2-192s", "SLH-DSA-SHA2-256f", "SLH-DSA-SHA2-256s",
	"SLH-DSA-SHAKE-128f", "SLH-DSA-SHAKE-128s", "SLH-DSA-SHAKE-192f", "SLH-DSA-SHAKE-192s", "SLH-DSA-SHAKE-256f", "SLH-DSA-SHAKE-256s",
	"MLDSA87-ECDSA-P384-SHA512", "MLDSA65-ECDSA-P256-SHA512", "MLDSA44-ECDSA-P256-SHA256", "MLDSA65-RSA3072-PSS-SHA512",
	"MLDSA65-Ed25519-SHA512", "MLDSA44-Ed25519-SHA512",
}

var signatureAlgorithms = []string{
	"RSA-SHA256", "RSA-SHA384", "RSA-SHA512", "ECDSA-SHA256", "ECDSA-SHA384", "ECDSA-SHA512",
	"ML-DSA-44", "ML-DSA-65", "ML-DSA-87",
	"SLH-DSA-SHA2-128f", "SLH-DSA-SHA2-128s", "SLH-DSA-SHA2-192f", "SLH-DSA-SHA2-192s", "SLH-DSA-SHA2-256f", "SLH-DSA-SHA2-256s",
	"SLH-DSA-SHAKE-128f", "SLH-DSA-SHAKE-128s", "SLH-DSA-SHAKE-192f", "SLH-DSA-SHAKE-192s", "SLH-DSA-SHAKE-256f", "SLH-DSA-SHAKE-256s",
	"MLDSA87-ECDSA-P384-SHA512", "MLDSA65-ECDSA-P256-SHA512", "MLDSA44-ECDSA-P256-SHA256", "MLDSA65-RSA3072-PSS-SHA512",
	"MLDSA65-Ed25519-SHA512", "MLDSA44-Ed25519-SHA512",
}

type alias struct{ policy, request string }

// The policy spelling the UI stores for each RSA and ECDSA algorithm, in the order errors list them.
var signatureAliases = []alias{
	{"SHA256-ECDSA", "ECDSA-SHA256"}, {"SHA384-ECDSA", "ECDSA-SHA384"}, {"SHA512-ECDSA", "ECDSA-SHA512"},
	{"SHA256-RSA", "RSA-SHA256"}, {"SHA384-RSA", "RSA-SHA384"}, {"SHA512-RSA", "RSA-SHA512"},
}

var keyAliases = []alias{
	{"ECDSA-P256", "EC_prime256v1"}, {"ECDSA-P384", "EC_secp384r1"}, {"ECDSA-P521", "EC_secp521r1"},
	{"RSA-2048", "RSA_2048"}, {"RSA-3072", "RSA_3072"}, {"RSA-4096", "RSA_4096"},
}

// AlgorithmKind is which list of a policy's algorithms rule a value belongs to.
type AlgorithmKind string

const (
	AlgorithmSignature AlgorithmKind = "signature"
	AlgorithmKey       AlgorithmKind = "key"
)

// Values lists every spelling a policy accepts: the aliases, then the request spellings.
func (k AlgorithmKind) Values() []string {
	aliases, values := k.vocabulary()
	out := make([]string, 0, len(aliases)+len(values))
	for _, a := range aliases {
		out = append(out, a.policy)
	}
	return append(out, values...)
}

// Documented lists one spelling per algorithm, as errors and docs show them.
func (k AlgorithmKind) Documented() []string {
	aliases, values := k.vocabulary()
	aliased := map[string]bool{}
	out := make([]string, 0, len(values))
	for _, a := range aliases {
		aliased[a.request] = true
		out = append(out, a.policy)
	}
	for _, v := range values {
		if !aliased[v] {
			out = append(out, v)
		}
	}
	return out
}

func (k AlgorithmKind) vocabulary() ([]alias, []string) {
	if k == AlgorithmSignature {
		return signatureAliases, signatureAlgorithms
	}
	return keyAliases, keyAlgorithms
}

func isPQCAlgorithm(algorithm string) bool {
	return strings.HasPrefix(algorithm, "ML-DSA-") || strings.HasPrefix(algorithm, "SLH-DSA-") || isCompositeAlgorithm(algorithm)
}

func isCompositeAlgorithm(algorithm string) bool { return strings.HasPrefix(algorithm, "MLDSA") }

func usesEd25519(algorithm string) bool {
	return isCompositeAlgorithm(algorithm) && strings.Contains(algorithm, "-Ed25519-")
}
