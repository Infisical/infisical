package models

import (
	"crypto/ecdsa"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"fmt"
)

// CSRRefusedError is a CSR whose key no KMIP client certificate may carry, with the TS refusal text.
type CSRRefusedError struct{ Message string }

func (e *CSRRefusedError) Error() string { return e.Message }

// pqcKeyAlgorithmOIDs names the ML-DSA, SLH-DSA (NIST CSOR) and composite ML-DSA (RFC 10073) key
// OIDs a CSR may carry, which the Go standard library does not parse.
var pqcKeyAlgorithmOIDs = map[string]KeyAlgorithm{
	"2.16.840.1.101.3.4.3.17": MLDSA44,
	"2.16.840.1.101.3.4.3.18": MLDSA65,
	"2.16.840.1.101.3.4.3.19": MLDSA87,
	"2.16.840.1.101.3.4.3.20": "SLH-DSA-SHA2-128s",
	"2.16.840.1.101.3.4.3.21": "SLH-DSA-SHA2-128f",
	"2.16.840.1.101.3.4.3.22": "SLH-DSA-SHA2-192s",
	"2.16.840.1.101.3.4.3.23": "SLH-DSA-SHA2-192f",
	"2.16.840.1.101.3.4.3.24": "SLH-DSA-SHA2-256s",
	"2.16.840.1.101.3.4.3.25": "SLH-DSA-SHA2-256f",
	"2.16.840.1.101.3.4.3.26": "SLH-DSA-SHAKE-128s",
	"2.16.840.1.101.3.4.3.27": "SLH-DSA-SHAKE-128f",
	"2.16.840.1.101.3.4.3.28": "SLH-DSA-SHAKE-192s",
	"2.16.840.1.101.3.4.3.29": "SLH-DSA-SHAKE-192f",
	"2.16.840.1.101.3.4.3.30": "SLH-DSA-SHAKE-256s",
	"2.16.840.1.101.3.4.3.31": "SLH-DSA-SHAKE-256f",
	"1.3.6.1.5.5.7.6.39":      "MLDSA44-Ed25519-SHA512",
	"1.3.6.1.5.5.7.6.40":      "MLDSA44-ECDSA-P256-SHA256",
	"1.3.6.1.5.5.7.6.41":      "MLDSA65-RSA3072-PSS-SHA512",
	"1.3.6.1.5.5.7.6.45":      "MLDSA65-ECDSA-P256-SHA512",
	"1.3.6.1.5.5.7.6.48":      "MLDSA65-Ed25519-SHA512",
	"1.3.6.1.5.5.7.6.49":      "MLDSA87-ECDSA-P384-SHA512",
}

// csrKeyAlgorithm names the key of a CSR, refusing the keys a KMIP client certificate cannot use
// with the TS messages. ML-DSA and SLH-DSA keys are ErrUnsupportedKeyAlgorithm.
func csrKeyAlgorithm(csr *x509.CertificateRequest) (KeyAlgorithm, error) {
	var spki struct {
		Algorithm pkix.AlgorithmIdentifier
		PublicKey asn1.BitString
	}
	if _, err := asn1.Unmarshal(csr.RawSubjectPublicKeyInfo, &spki); err == nil {
		if algorithm, known := pqcKeyAlgorithmOIDs[spki.Algorithm.Algorithm.String()]; known {
			if algorithm.IsComposite() {
				return "", &CSRRefusedError{Message: fmt.Sprintf("KMIP client certificates can't use composite %s keys. Generate the CSR with an RSA, ECDSA or ML-DSA key.", algorithm)}
			}
			return "", fmt.Errorf("%w: %s", ErrUnsupportedKeyAlgorithm, algorithm)
		}
	}
	switch key := csr.PublicKey.(type) {
	case *rsa.PublicKey:
		if algorithm, err := keyAlgorithmOf(key); err == nil {
			return algorithm, nil
		}
		return "", &CSRRefusedError{Message: fmt.Sprintf("Unsupported RSA key size in CSR: %d. Supported: 2048, 3072, 4096", key.N.BitLen())}
	case *ecdsa.PublicKey:
		if algorithm, err := keyAlgorithmOf(key); err == nil {
			return algorithm, nil
		}
		return "", &CSRRefusedError{Message: fmt.Sprintf("Unsupported ECDSA curve in CSR: %s. Supported: P-256, P-384, P-521", key.Curve.Params().Name)}
	}
	return "", &CSRRefusedError{Message: fmt.Sprintf("Unsupported key algorithm in CSR: %s. Supported: RSASSA-PKCS1-v1_5, ECDSA, ML-DSA, SLH-DSA, composite ML-DSA", csr.PublicKeyAlgorithm)}
}
