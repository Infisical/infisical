package models_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
)

func issue(t *testing.T, cn string, parent *x509.Certificate, parentKey *ecdsa.PrivateKey) (*x509.Certificate, *ecdsa.PrivateKey, string) {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(time.Now().UnixNano()), Subject: pkix.Name{CommonName: cn},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: true, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign,
	}
	if parent == nil {
		parent, parentKey = tmpl, key
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, parent, &key.PublicKey, parentKey)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	return cert, key, string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

func TestCheckCAChain(t *testing.T) {
	root, rootKey, rootPEM := issue(t, "root", nil, nil)
	_, _, intermediatePEM := issue(t, "intermediate", root, rootKey)
	_, _, otherPEM := issue(t, "other", nil, nil)

	if err := models.CheckCAChain(rootPEM); err != nil {
		t.Fatalf("single certificate: %v", err)
	}
	if err := models.CheckCAChain(intermediatePEM + rootPEM); err != nil {
		t.Fatalf("intermediate then root: %v", err)
	}
	if err := models.CheckCAChain(intermediatePEM + otherPEM); err == nil || !strings.Contains(err.Error(), "Invalid certificate chain") {
		t.Fatalf("unrelated certificate: %v", err)
	}
	if err := models.CheckCAChain("not pem"); err == nil || !strings.Contains(err.Error(), "Failed to parse certificate chain") {
		t.Fatalf("garbage: %v", err)
	}
}

func TestCAType(t *testing.T) {
	if err := models.CAType("internal").CheckAllowsEnrollment("EST"); err != nil {
		t.Fatal(err)
	}
	if err := models.CAType("digicert").CheckAllowsEnrollment("ACME"); err != nil {
		t.Fatal(err)
	}
	if err := models.CAType("zerossl").CheckAllowsEnrollment("ACME"); err == nil {
		t.Fatal("ZeroSSL only supports API enrollment")
	}
}
