package models

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"fmt"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// KeySource is where a signer certificate's private key lives.
type KeySource string

const (
	KeySourceInfisical KeySource = "infisical"
	KeySourceHSM       KeySource = "hsm"
)

// CertificateMaterial is a signer certificate's key location and encrypted key and body, as stored.
type CertificateMaterial struct {
	CertificateID        uuid.UUID
	KeySource            KeySource
	KeyAlgorithm         *string
	NotAfter             time.Time
	HsmConnectorID       *uuid.UUID
	HsmKeyLabel          *string
	HsmKeyID             *string
	EncryptedPrivateKey  []byte
	EncryptedCertificate []byte
}

// IsHSM reports whether the private key is held by an HSM.
func (c *CertificateMaterial) IsHSM() bool { return c.KeySource == KeySourceHSM }

// KeyFamily is the signing key family the signing service is keyed on: every RSA key is RSA_4096.
func KeyFamily(key any) (string, error) {
	switch k := key.(type) {
	case *rsa.PublicKey, *rsa.PrivateKey:
		return "RSA_4096", nil
	case *ecdsa.PublicKey:
		return curveFamily(k.Curve)
	case *ecdsa.PrivateKey:
		return curveFamily(k.Curve)
	}
	return "", errutil.BadRequest("Unsupported key type: %T", key)
}

func curveFamily(curve elliptic.Curve) (string, error) {
	switch curve {
	case elliptic.P256():
		return "ECC_NIST_P256", nil
	case elliptic.P384():
		return "ECC_NIST_P384", nil
	case elliptic.P521():
		return "ECC_NIST_P521", nil
	}
	return "", errutil.BadRequest("Unsupported EC curve: %s. Supported curves: P-256, P-384, P-521.", curve.Params().Name)
}

// PublicKeyAlgorithm names a public key for a verifier: RSA keys carry their real size.
func PublicKeyAlgorithm(pub any) (string, error) {
	if k, ok := pub.(*rsa.PublicKey); ok {
		return fmt.Sprintf("RSA_%d", k.N.BitLen()), nil
	}
	return KeyFamily(pub)
}

// ParsePrivateKeyPEM parses a PKCS#8 PEM private key.
func ParsePrivateKeyPEM(data []byte) (any, error) {
	block, _ := pem.Decode(data)
	if block == nil {
		return nil, fmt.Errorf("no PEM block")
	}
	return x509.ParsePKCS8PrivateKey(block.Bytes)
}

// ParseCertificate parses a certificate stored as DER or PEM.
func ParseCertificate(data []byte) (*x509.Certificate, error) {
	if block, _ := pem.Decode(data); block != nil {
		data = block.Bytes
	}
	return x509.ParseCertificate(data)
}

// CertificatePEM encodes the certificate as PEM.
func CertificatePEM(cert *x509.Certificate) string {
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw}))
}

// SerialHex is the certificate serial as lowercase hex.
func SerialHex(cert *x509.Certificate) string {
	return strings.ToLower(cert.SerialNumber.Text(16))
}

// AssertSigningAlgorithmFits refuses a signing algorithm of the other key family.
func AssertSigningAlgorithmFits(signingAlgorithm, keyFamily string) error {
	isRSAKey := strings.HasPrefix(keyFamily, "RSA")
	if isRSAKey && !strings.HasPrefix(signingAlgorithm, "RSASSA") {
		return errutil.BadRequest("RSA key cannot be used with signing algorithm %s", signingAlgorithm)
	}
	if !isRSAKey && !strings.HasPrefix(signingAlgorithm, "ECDSA") {
		return errutil.BadRequest("ECC key cannot be used with signing algorithm %s", signingAlgorithm)
	}
	return nil
}
