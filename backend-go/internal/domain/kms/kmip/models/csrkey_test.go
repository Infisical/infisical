package models

import (
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
)

func csrWithKeyOID(t *testing.T, oid asn1.ObjectIdentifier) *x509.CertificateRequest {
	t.Helper()
	spki, err := asn1.Marshal(struct {
		Algorithm pkix.AlgorithmIdentifier
		PublicKey asn1.BitString
	}{pkix.AlgorithmIdentifier{Algorithm: oid}, asn1.BitString{Bytes: []byte{1, 2, 3}, BitLength: 24}})
	if err != nil {
		t.Fatal(err)
	}
	return &x509.CertificateRequest{RawSubjectPublicKeyInfo: spki}
}

func TestSignClientCSR_RefusesCompositeKeys(t *testing.T) {
	h, err := NewHierarchy(uuid.New(), ECDSAP256, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.Client.SignClientCSR(uuid.New(), "project-1", csrWithKeyOID(t, asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 6, 45}), time.Now(), time.Hour)
	var refused *CSRRefusedError
	if !errors.As(err, &refused) || refused.Message != "KMIP client certificates can't use composite MLDSA65-ECDSA-P256-SHA512 keys. Generate the CSR with an RSA, ECDSA or ML-DSA key." {
		t.Fatalf("got %v", err)
	}
}

func TestSignClientCSR_MLDSAKeyIsUnsupported(t *testing.T) {
	h, err := NewHierarchy(uuid.New(), ECDSAP256, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.Client.SignClientCSR(uuid.New(), "project-1", csrWithKeyOID(t, asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 3, 18}), time.Now(), time.Hour)
	if !errors.Is(err, ErrUnsupportedKeyAlgorithm) {
		t.Fatalf("got %v", err)
	}
}

func TestSignClientCSR_RefusesUnsupportedRSASize(t *testing.T) {
	h, err := NewHierarchy(uuid.New(), ECDSAP256, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	key, err := rsa.GenerateKey(rand.Reader, 1024)
	if err != nil {
		t.Fatal(err)
	}
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{}, key)
	if err != nil {
		t.Fatal(err)
	}
	csr, err := x509.ParseCertificateRequest(der)
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.Client.SignClientCSR(uuid.New(), "project-1", csr, time.Now(), time.Hour)
	var refused *CSRRefusedError
	if !errors.As(err, &refused) || refused.Message != "Unsupported RSA key size in CSR: 1024. Supported: 2048, 3072, 4096" {
		t.Fatalf("got %v", err)
	}
}

func TestLeafBasicConstraintsAreNotCritical(t *testing.T) {
	h, err := NewHierarchy(uuid.New(), ECDSAP256, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	issued, err := h.Client.IssueClientCertificate(uuid.New(), "project-1", ECDSAP256, time.Now(), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	leaf, err := x509.ParseCertificate(issued.CertificateDER)
	if err != nil {
		t.Fatal(err)
	}
	if !leaf.BasicConstraintsValid || leaf.IsCA {
		t.Fatal("leaf must carry basic constraints with cA false")
	}
	for _, ext := range leaf.Extensions {
		if ext.Id.Equal(asn1.ObjectIdentifier{2, 5, 29, 19}) && ext.Critical {
			t.Fatal("leaf basic constraints must not be critical")
		}
	}
}
