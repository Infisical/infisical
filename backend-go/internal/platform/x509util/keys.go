package x509util

import (
	"crypto"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"fmt"
	"strings"
)

type KeyAlgorithm string

const (
	KeyRSA2048    KeyAlgorithm = "RSA_2048"
	KeyRSA3072    KeyAlgorithm = "RSA_3072"
	KeyRSA4096    KeyAlgorithm = "RSA_4096"
	KeyECDSAP256  KeyAlgorithm = "EC_prime256v1"
	KeyECDSAP384  KeyAlgorithm = "EC_secp384r1"
	KeyECDSAP521  KeyAlgorithm = "EC_secp521r1"
	KeyMLDSA44    KeyAlgorithm = "ML-DSA-44"
	KeyMLDSA65    KeyAlgorithm = "ML-DSA-65"
	KeyMLDSA87    KeyAlgorithm = "ML-DSA-87"
	KeySLHDSA128F KeyAlgorithm = "SLH-DSA-SHA2-128f"
	KeySLHDSA128S KeyAlgorithm = "SLH-DSA-SHA2-128s"
	KeySLHDSA192F KeyAlgorithm = "SLH-DSA-SHA2-192f"
	KeySLHDSA192S KeyAlgorithm = "SLH-DSA-SHA2-192s"
	KeySLHDSA256F KeyAlgorithm = "SLH-DSA-SHA2-256f"
	KeySLHDSA256S KeyAlgorithm = "SLH-DSA-SHA2-256s"

	KeyMLDSA87ECDSAP384SHA512  KeyAlgorithm = "MLDSA87-ECDSA-P384-SHA512"
	KeyMLDSA65ECDSAP256SHA512  KeyAlgorithm = "MLDSA65-ECDSA-P256-SHA512"
	KeyMLDSA44ECDSAP256SHA256  KeyAlgorithm = "MLDSA44-ECDSA-P256-SHA256"
	KeyMLDSA65RSA3072PSSSHA512 KeyAlgorithm = "MLDSA65-RSA3072-PSS-SHA512"
	KeyMLDSA65Ed25519SHA512    KeyAlgorithm = "MLDSA65-Ed25519-SHA512"
	KeyMLDSA44Ed25519SHA512    KeyAlgorithm = "MLDSA44-Ed25519-SHA512"
)

// IsComposite reports whether a is an ML-DSA composite (post-quantum plus classical) algorithm.
func (a KeyAlgorithm) IsComposite() bool {
	switch a {
	case KeyMLDSA87ECDSAP384SHA512, KeyMLDSA65ECDSAP256SHA512, KeyMLDSA44ECDSAP256SHA256,
		KeyMLDSA65RSA3072PSSSHA512, KeyMLDSA65Ed25519SHA512, KeyMLDSA44Ed25519SHA512:
		return true
	}
	return false
}

// ClassicalKeyAlgorithms are the algorithms the Go backend can generate and sign with today.
var ClassicalKeyAlgorithms = []KeyAlgorithm{KeyRSA2048, KeyRSA3072, KeyRSA4096, KeyECDSAP256, KeyECDSAP384, KeyECDSAP521}

func (a KeyAlgorithm) IsClassical() bool {
	for _, c := range ClassicalKeyAlgorithms {
		if a == c {
			return true
		}
	}
	return false
}

func (a KeyAlgorithm) IsSLHDSA() bool { return strings.HasPrefix(string(a), "SLH-DSA") }

func (a KeyAlgorithm) IsPQC() bool {
	return strings.HasPrefix(string(a), "ML-DSA") || a.IsSLHDSA() || a.IsComposite()
}

// GenerateKey creates a software key for a classical algorithm.
func GenerateKey(a KeyAlgorithm) (crypto.Signer, error) {
	switch a {
	case KeyRSA2048:
		return rsa.GenerateKey(rand.Reader, 2048)
	case KeyRSA3072:
		return rsa.GenerateKey(rand.Reader, 3072)
	case KeyRSA4096:
		return rsa.GenerateKey(rand.Reader, 4096)
	case KeyECDSAP256:
		return ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	case KeyECDSAP384:
		return ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	case KeyECDSAP521:
		return ecdsa.GenerateKey(elliptic.P521(), rand.Reader)
	case KeyMLDSA44, KeyMLDSA65, KeyMLDSA87, KeySLHDSA128F, KeySLHDSA128S, KeySLHDSA192F, KeySLHDSA192S, KeySLHDSA256F, KeySLHDSA256S:
	}
	return nil, fmt.Errorf("x509util: key algorithm %q is not supported", a)
}

// SignatureAlgorithm is the default signature for a key algorithm (keyAlgorithmToAlgCfg in TS):
// RSA signs PKCS#1 v1.5 with SHA-256, ECDSA with the hash matching the curve.
func SignatureAlgorithm(a KeyAlgorithm) x509.SignatureAlgorithm {
	switch a {
	case KeyECDSAP256:
		return x509.ECDSAWithSHA256
	case KeyECDSAP384:
		return x509.ECDSAWithSHA384
	case KeyECDSAP521:
		return x509.ECDSAWithSHA512
	case KeyRSA2048, KeyRSA3072, KeyRSA4096:
		return x509.SHA256WithRSA
	case KeyMLDSA44, KeyMLDSA65, KeyMLDSA87, KeySLHDSA128F, KeySLHDSA128S, KeySLHDSA192F, KeySLHDSA192S, KeySLHDSA256F, KeySLHDSA256S:
	}
	return x509.UnknownSignatureAlgorithm
}

// KeyAlgorithmOf names the algorithm of a classical public key.
func KeyAlgorithmOf(pub crypto.PublicKey) (KeyAlgorithm, bool) {
	switch k := pub.(type) {
	case *rsa.PublicKey:
		switch k.N.BitLen() {
		case 2048:
			return KeyRSA2048, true
		case 3072:
			return KeyRSA3072, true
		case 4096:
			return KeyRSA4096, true
		}
	case *ecdsa.PublicKey:
		switch k.Curve {
		case elliptic.P256():
			return KeyECDSAP256, true
		case elliptic.P384():
			return KeyECDSAP384, true
		case elliptic.P521():
			return KeyECDSAP521, true
		}
	}
	return "", false
}
