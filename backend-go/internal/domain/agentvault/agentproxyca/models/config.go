// Package models holds an organization's Agent Proxy root CA and the certificates it signs.
package models

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"math/big"
	"time"

	"github.com/google/uuid"
)

// KeyAlgorithm is the root CA's key algorithm, as the TS CertKeyAlgorithm names it.
const KeyAlgorithm = "EC_prime256v1"

const (
	rootValidityYears = 10
	intermediateTTL   = 7 * 24 * time.Hour
	// clockSkew backdates the start and extends the end of every certificate, as the TS x509 helpers do.
	clockSkew = 2 * time.Minute
)

// Config is an organization's Agent Proxy root CA, its certificate and key encrypted with the org's data key.
type Config struct {
	ID                         uuid.UUID
	OrgID                      uuid.UUID
	RootCaKeyAlgorithm         string
	RootCaIssuedAt             time.Time
	RootCaExpiration           time.Time
	RootCaSerialNumber         string
	EncryptedRootCaCertificate []byte
	EncryptedRootCaPrivateKey  []byte
}

// RootCA is a decrypted root CA.
type RootCA struct {
	Certificate *x509.Certificate
	Key         *ecdsa.PrivateKey
}

// NewRootCA generates an org's self-signed root CA and returns it with its DER certificate and PKCS#8 key.
func NewRootCA(orgID uuid.UUID, now time.Time) (ca *RootCA, certificateDER, keyDER []byte, serial string, expiration time.Time, err error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, nil, nil, "", time.Time{}, err
	}
	serialHex, serialNumber, err := newSerialNumber()
	if err != nil {
		return nil, nil, nil, "", time.Time{}, err
	}
	expiration = now.AddDate(rootValidityYears, 0, 0)
	template := &x509.Certificate{
		SerialNumber:          serialNumber,
		Subject:               pkix.Name{Organization: []string{orgID.String()}, CommonName: "Infisical Agent Proxy Root CA"},
		NotBefore:             now.Add(-clockSkew),
		NotAfter:              expiration.Add(clockSkew),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            -1,
		SignatureAlgorithm:    x509.ECDSAWithSHA256,
	}
	certificateDER, err = x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return nil, nil, nil, "", time.Time{}, err
	}
	certificate, err := x509.ParseCertificate(certificateDER)
	if err != nil {
		return nil, nil, nil, "", time.Time{}, err
	}
	keyDER, err = x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, nil, nil, "", time.Time{}, err
	}
	return &RootCA{Certificate: certificate, Key: key}, certificateDER, keyDER, serialHex, expiration, nil
}

// ParseRootCA restores a decrypted root CA.
func ParseRootCA(certificateDER, keyDER []byte) (*RootCA, error) {
	certificate, err := x509.ParseCertificate(certificateDER)
	if err != nil {
		return nil, err
	}
	parsed, err := x509.ParsePKCS8PrivateKey(keyDER)
	if err != nil {
		return nil, err
	}
	key, ok := parsed.(*ecdsa.PrivateKey)
	if !ok {
		return nil, x509.ErrUnsupportedAlgorithm
	}
	return &RootCA{Certificate: certificate, Key: key}, nil
}

// ParseIntermediatePublicKey accepts only an ECDSA P-256 public key in PEM.
func ParseIntermediatePublicKey(publicKeyPEM string) (*ecdsa.PublicKey, bool) {
	block, _ := pem.Decode([]byte(publicKeyPEM))
	if block == nil {
		return nil, false
	}
	parsed, err := x509.ParsePKIXPublicKey(block.Bytes)
	if err != nil {
		return nil, false
	}
	key, ok := parsed.(*ecdsa.PublicKey)
	if !ok || key.Curve != elliptic.P256() {
		return nil, false
	}
	return key, true
}

// Intermediate is a signed intermediate CA certificate.
type Intermediate struct {
	CertificatePEM string
	IssuedAt       time.Time
	Expiration     time.Time
	SerialNumber   string
}

// SignIntermediate issues a week-long intermediate CA for the proxy's key, never outliving the root.
func (ca *RootCA) SignIntermediate(orgID uuid.UUID, publicKey *ecdsa.PublicKey, now time.Time) (*Intermediate, error) {
	serialHex, serialNumber, err := newSerialNumber()
	if err != nil {
		return nil, err
	}
	expiration := now.Add(intermediateTTL).Add(clockSkew)
	if ca.Certificate.NotAfter.Before(expiration) {
		expiration = ca.Certificate.NotAfter
	}
	template := &x509.Certificate{
		SerialNumber:          serialNumber,
		Subject:               pkix.Name{Organization: []string{orgID.String()}, CommonName: "Infisical Agent Proxy Intermediate CA"},
		NotBefore:             now.Add(-clockSkew),
		NotAfter:              expiration,
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
		SignatureAlgorithm:    x509.ECDSAWithSHA256,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, ca.Certificate, publicKey, ca.Key)
	if err != nil {
		return nil, err
	}
	return &Intermediate{CertificatePEM: ToPEM(der), IssuedAt: now, Expiration: expiration, SerialNumber: serialHex}, nil
}

// ToPEM encodes a DER certificate.
func ToPEM(der []byte) string {
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

func newSerialNumber() (string, *big.Int, error) {
	serial := make([]byte, 20)
	if _, err := rand.Read(serial); err != nil {
		return "", nil, err
	}
	serial[0] &= 0x7f
	if serial[0] == 0 {
		serial[0] = 0x01
	}
	return hex.EncodeToString(serial), new(big.Int).SetBytes(serial), nil
}
