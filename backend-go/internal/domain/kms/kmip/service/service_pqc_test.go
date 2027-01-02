package service_test

import (
	"bytes"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"testing"

	"github.com/infisical/api/internal/domain/kms/kmip/models"
	"github.com/infisical/api/internal/domain/kms/kmip/service"
	"github.com/infisical/api/internal/platform/crypto/pqc"
	"github.com/infisical/api/internal/platform/crypto/pqcopenssl"
)

func requirePQCOpenSSL(t *testing.T) {
	t.Helper()
	if availability := pqcopenssl.Check(t.Context()); !availability.Available {
		t.Skip("PQC OpenSSL is not installed; set PQC_OPENSSL_BIN_PATH and PQC_OPENSSL_LIB_PATH to run")
	}
}

func TestPostQuantumClientCertificates(t *testing.T) {
	requirePQCOpenSSL(t)
	h := newHarness(t)
	ctx := t.Context()
	client := h.client(t)

	t.Run("issues an ML-DSA certificate with a generated key", func(t *testing.T) {
		issued, err := h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: client.ID, TTL: "1h", KeyAlgorithm: models.MLDSA65})
		if err != nil {
			t.Fatal(err)
		}
		cert := parseCert(t, issued.Certificate)
		block, _ := pem.Decode([]byte(issued.PrivateKey))
		if block == nil || block.Type != "PRIVATE KEY" {
			t.Fatalf("private key: %q", issued.PrivateKey)
		}
		if cert.Subject.CommonName != client.ID.String() || cert.ExtKeyUsage[0] != x509.ExtKeyUsageClientAuth {
			t.Fatalf("certificate: %+v", cert.Subject)
		}
		derived, err := pqcopenssl.DerivePublicKey(ctx, block.Bytes)
		if err != nil || !bytes.Equal(derived, cert.RawSubjectPublicKeyInfo) {
			t.Fatalf("the certificate must carry the returned key's public half: %v", err)
		}
		stored, err := h.store.FindClientCertificateBySerials(ctx, []string{issued.SerialNumber})
		if err != nil || stored == nil || stored.KeyAlgorithm != models.MLDSA65 {
			t.Fatalf("stored: %+v, %v", stored, err)
		}
	})

	t.Run("signs an ML-DSA CSR and rejects a tampered one", func(t *testing.T) {
		private, public, err := pqc.GenerateKey(ctx, string(models.MLDSA44))
		if err != nil {
			t.Fatal(err)
		}
		subject, _ := asn1.Marshal(pkix.Name{CommonName: "ignored", Organization: []string{"Acme"}}.ToRDNSequence())
		der, err := pqc.CreateCertificateRequest(ctx, &pqc.CertificateRequestTemplate{RawSubject: subject, PublicKeySPKI: public.DER}, private)
		if err != nil {
			t.Fatal(err)
		}
		csr := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: der}))
		issued, err := h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: client.ID, TTL: "1h", CSR: csr})
		if err != nil {
			t.Fatal(err)
		}
		cert := parseCert(t, issued.Certificate)
		if !bytes.Equal(cert.RawSubjectPublicKeyInfo, public.DER) || cert.Subject.Organization[0] != "Acme" || issued.PrivateKey != "" {
			t.Fatalf("certificate: %+v", cert.Subject)
		}

		before := h.store.ClientCertificateCount()
		der[len(der)-1] ^= 0xff
		tampered := string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: der}))
		_, err = h.svc.CreateClientCertificate(ctx, h.actor, service.CreateClientCertificateInput{ClientID: client.ID, TTL: "1h", CSR: tampered})
		wantErr(t, err, 400, "Invalid CSR signature")
		if h.store.ClientCertificateCount() != before {
			t.Fatal("a refused CSR must store no certificate")
		}
	})
}

func TestRegisterServerWithPostQuantumKey(t *testing.T) {
	requirePQCOpenSSL(t)
	h := newHarness(t)
	registration, err := h.svc.RegisterServer(t.Context(), h.actor, service.RegisterServerInput{HostnamesOrIPs: "localhost", TTL: "1y", KeyAlgorithm: models.KeyAlgorithm("SLH-DSA-SHA2-128f")})
	if err != nil {
		t.Fatal(err)
	}
	cert := parseCert(t, registration.Certificate)
	if cert.DNSNames[0] != "localhost" || cert.ExtKeyUsage[0] != x509.ExtKeyUsageServerAuth || cert.PublicKeyAlgorithm != x509.UnknownPublicKeyAlgorithm {
		t.Fatalf("server certificate: %+v", cert)
	}
}
