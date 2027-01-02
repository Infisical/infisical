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

func csrWithKeyOID(t *testing.T, oid asn1.ObjectIdentifier) *CSR {
	t.Helper()
	spki, err := asn1.Marshal(struct {
		Algorithm pkix.AlgorithmIdentifier
		PublicKey asn1.BitString
	}{pkix.AlgorithmIdentifier{Algorithm: oid}, asn1.BitString{Bytes: []byte{1, 2, 3}, BitLength: 24}})
	if err != nil {
		t.Fatal(err)
	}
	return &CSR{request: &x509.CertificateRequest{Raw: []byte("request"), RawSubjectPublicKeyInfo: spki}}
}

func verifierReturning(t *testing.T, valid bool) (PostQuantumVerifier, *int) {
	t.Helper()
	calls := 0
	return func(requestDER []byte) (bool, error) {
		calls++
		if string(requestDER) != "request" {
			t.Fatalf("verifier got %q", requestDER)
		}
		return valid, nil
	}, &calls
}

func mustNotVerify(t *testing.T) PostQuantumVerifier {
	return func([]byte) (bool, error) {
		t.Fatal("classical CSRs must not reach the post-quantum verifier")
		return false, nil
	}
}

func TestSignClientCSR_RefusesCompositeKeys(t *testing.T) {
	h, err := NewHierarchy(uuid.New(), ECDSAP256, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	verify, calls := verifierReturning(t, true)
	_, err = h.Client.SignClientCSR(uuid.New(), "project-1", csrWithKeyOID(t, asn1.ObjectIdentifier{1, 3, 6, 1, 5, 5, 7, 6, 45}), verify, time.Now(), time.Hour)
	var refused *CSRRefusedError
	if !errors.As(err, &refused) || refused.Message != "KMIP client certificates can't use composite MLDSA65-ECDSA-P256-SHA512 keys. Generate the CSR with an RSA, ECDSA or ML-DSA key." {
		t.Fatalf("got %v", err)
	}
	if *calls != 0 {
		t.Fatal("a refused key must not be verified")
	}
}

func TestSignClientCSR_MLDSAKey(t *testing.T) {
	h, err := NewHierarchy(uuid.New(), ECDSAP256, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	mldsa65 := asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 3, 18}

	reject, _ := verifierReturning(t, false)
	if _, err := h.Client.SignClientCSR(uuid.New(), "project-1", csrWithKeyOID(t, mldsa65), reject, time.Now(), time.Hour); !errors.Is(err, ErrInvalidCSR) {
		t.Fatalf("bad signature: %v", err)
	}

	accept, calls := verifierReturning(t, true)
	issued, err := h.Client.SignClientCSR(uuid.New(), "project-1", csrWithKeyOID(t, mldsa65), accept, time.Now(), time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if *calls != 1 || issued.KeyAlgorithm != MLDSA65 || issued.PrivateKeyPEM != "" {
		t.Fatalf("issued %+v after %d verifications", issued, *calls)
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
	request, err := x509.ParseCertificateRequest(der)
	if err != nil {
		t.Fatal(err)
	}
	_, err = h.Client.SignClientCSR(uuid.New(), "project-1", &CSR{request: request}, mustNotVerify(t), time.Now(), time.Hour)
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
	issued, err := h.Client.IssueClientCertificate(uuid.New(), "project-1", mustClassicalKey(t, ECDSAP256), time.Now(), time.Hour)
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
