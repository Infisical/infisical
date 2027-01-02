package models

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/sha256"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/hex"
	"encoding/pem"
	"errors"
	"fmt"
	"math/big"
	"strings"
	"time"
)

const (
	rootCaValidityYears = 10
	certClockSkew       = 2 * time.Minute
)

// GeneratedRootCa is a new CA before its key is sealed.
type GeneratedRootCa struct {
	Certificate   string
	PrivateKeyPEM string
	Fingerprint   string
	ExpiresAt     time.Time
}

// GenerateRootCa makes the same key type and subject the CLI uses for a CA it makes itself, so agents see no
// difference.
func GenerateRootCa(now time.Time) (*GeneratedRootCa, error) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		return nil, fmt.Errorf("generate key: %w", err)
	}
	serial := make([]byte, 20)
	if _, err := rand.Read(serial); err != nil {
		return nil, fmt.Errorf("serial: %w", err)
	}
	serial[0] &= 0x7f
	if serial[0] == 0 {
		serial[0] = 0x01
	}
	template := &x509.Certificate{
		SerialNumber:          new(big.Int).SetBytes(serial),
		Subject:               pkix.Name{CommonName: "Infisical Agent Vault Proxy"},
		NotBefore:             now.Add(-certClockSkew),
		NotAfter:              now.AddDate(rootCaValidityYears, 0, 0).Add(certClockSkew),
		KeyUsage:              x509.KeyUsageCertSign | x509.KeyUsageCRLSign,
		BasicConstraintsValid: true,
		IsCA:                  true,
		MaxPathLen:            0,
		MaxPathLenZero:        true,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		return nil, fmt.Errorf("create certificate: %w", err)
	}
	pkcs8, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		return nil, fmt.Errorf("marshal key: %w", err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		return nil, fmt.Errorf("parse certificate: %w", err)
	}
	return &GeneratedRootCa{
		Certificate:   string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
		PrivateKeyPEM: string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: pkcs8})),
		Fingerprint:   fingerprintOf(der),
		ExpiresAt:     cert.NotAfter,
	}, nil
}

// fingerprintOf is "SHA256:AB:CD:..." over the DER bytes, the form the CLI reports.
func fingerprintOf(der []byte) string {
	sum := sha256.Sum256(der)
	hexed := strings.ToUpper(hex.EncodeToString(sum[:]))
	pairs := make([]string, 0, len(sum))
	for i := 0; i < len(hexed); i += 2 {
		pairs = append(pairs, hexed[i:i+2])
	}
	return "SHA256:" + strings.Join(pairs, ":")
}

// HeldRootCa is what a stored certificate says about itself.
type HeldRootCa struct {
	Fingerprint string
	ExpiresAt   time.Time
}

// ReadRootCa reads a stored certificate without checking its validity, so an expired one still compares by
// fingerprint.
func ReadRootCa(certificatePEM string) (*HeldRootCa, error) {
	block, _ := pem.Decode([]byte(certificatePEM))
	if block == nil {
		return nil, errors.New("not a PEM certificate")
	}
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		return nil, fmt.Errorf("parse certificate: %w", err)
	}
	return &HeldRootCa{Fingerprint: fingerprintOf(block.Bytes), ExpiresAt: cert.NotAfter}, nil
}
