package models_test

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"math/big"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
)

func selfSignedPEM(t *testing.T) string {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "ca"}, NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))
}

func TestChainHasComposite(t *testing.T) {
	ecdsaPEM := selfSignedPEM(t)
	if models.ChainHasComposite(ecdsaPEM, "", ecdsaPEM+ecdsaPEM) {
		t.Fatal("an ECDSA chain is not composite")
	}
	block, _ := pem.Decode([]byte(ecdsaPEM))
	ecdsaOID, _ := asn1.Marshal(asn1.ObjectIdentifier{1, 2, 840, 10045, 4, 3, 2})
	compositeOID, _ := asn1.Marshal(asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 6, 45})
	if len(ecdsaOID) != len(compositeOID) {
		t.Fatal("OID encodings must have the same length to swap them in place")
	}
	swapped := []byte(strings.Replace(string(block.Bytes), string(ecdsaOID), string(compositeOID), -1))
	compositePEM := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: swapped}))
	if !models.ChainHasComposite(ecdsaPEM, compositePEM) {
		t.Fatal("a chain with a composite-signed certificate is composite")
	}
}

func TestSCEPUnsupportedReason(t *testing.T) {
	if models.SCEPUnsupportedReason("RSA_2048", false) != nil {
		t.Fatal("RSA is supported")
	}
	if r := models.SCEPUnsupportedReason("MLDSA44-Ed25519-SHA512", true); r == nil || !strings.Contains(*r, "composite key") {
		t.Fatalf("composite key reason = %v", r)
	}
	if r := models.SCEPUnsupportedReason("EC_prime256v1", true); r == nil || !strings.Contains(*r, "certificate chain has a composite certificate") {
		t.Fatalf("composite chain reason = %v", r)
	}
}
