package service_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"encoding/pem"
	"math/big"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/est/models"
	"github.com/infisical/api/internal/domain/certificates/est/service"
)

type issued struct {
	cert *x509.Certificate
	key  *ecdsa.PrivateKey
}

func issue(t *testing.T, subject string, parent *issued, isCA bool, sans []string) *issued {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	serial, _ := rand.Int(rand.Reader, new(big.Int).Lsh(big.NewInt(1), 120))
	tmpl := &x509.Certificate{
		SerialNumber: serial, Subject: pkix.Name{CommonName: subject}, DNSNames: sans,
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour),
		IsCA: isCA, BasicConstraintsValid: true, KeyUsage: x509.KeyUsageCertSign | x509.KeyUsageDigitalSignature,
	}
	signer, signerKey := tmpl, key
	if parent != nil {
		signer, signerKey = parent.cert, parent.key
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, signer, &key.PublicKey, signerKey)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	return &issued{cert: cert, key: key}
}

func pemOf(certs ...*issued) string {
	var b strings.Builder
	for _, c := range certs {
		_ = pem.Encode(&b, &pem.Block{Type: "CERTIFICATE", Bytes: c.cert.Raw})
	}
	return b.String()
}

func csrFor(t *testing.T, subject string, sans []string) string {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	der, err := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: subject}, DNSNames: sans}, key)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: der}))
}

// pkcs7Certs decodes a certs-only PKCS#7 body back into its certificates.
func pkcs7Certs(t *testing.T, body string) []*x509.Certificate {
	t.Helper()
	der, err := base64.StdEncoding.DecodeString(strings.ReplaceAll(body, "\n", ""))
	if err != nil {
		t.Fatal(err)
	}
	var ci struct {
		ContentType asn1.ObjectIdentifier
		Content     asn1.RawValue `asn1:"explicit,tag:0"`
	}
	if _, err := asn1.Unmarshal(der, &ci); err != nil {
		t.Fatal(err)
	}
	var sd struct {
		Version          int
		DigestAlgorithms asn1.RawValue
		Encap            asn1.RawValue
		Certificates     asn1.RawValue `asn1:"tag:0"`
		SignerInfos      asn1.RawValue
	}
	if _, err := asn1.Unmarshal(ci.Content.Bytes, &sd); err != nil {
		t.Fatal(err)
	}
	certs, err := x509.ParseCertificates(sd.Certificates.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	return certs
}

type estFixture struct {
	svc       *service.Service
	deps      *fakeDeps
	root, int *issued
	profileID uuid.UUID
	scope     service.Scope
}

func newESTFixture(t *testing.T, cfg models.ConfigRecord) *estFixture {
	svc, s, d := newServiceWithDeps(t)
	root := issue(t, "root", nil, true, nil)
	inter := issue(t, "intermediate", root, true, nil)
	d.active[testCAID] = &service.CA{ProjectID: "p", Certificate: inter.cert.Raw, ChainPEM: pemOf(root)}
	d.versions[testCAID] = []service.CA{*d.active[testCAID]}
	cfg.Enabled = true
	cfg.HashedPassphrase = hashed(t, "passphrase")
	profileID := uuid.New()
	s.PutProfile(models.Profile{ID: profileID, ProjectID: "p", CaID: &testCAID, EnrollmentType: "est", Config: models.RestoreConfig(cfg)})
	return &estFixture{svc: svc, deps: d, root: root, int: inter, profileID: profileID, scope: service.Scope{Identifier: profileID.String()}}
}

func (f *estFixture) enroll(csr, clientCert string, reenroll bool) (string, error) {
	return f.svc.Enroll(context.Background(), service.EnrollInput{
		Scope: f.scope, Authorization: basic("u", "passphrase"), CSR: csr, ClientCert: clientCert, Reenroll: reenroll,
	})
}

func TestCACertsReturnsCAAndChainAsPKCS7(t *testing.T) {
	f := newESTFixture(t, models.ConfigRecord{})
	body, err := f.svc.CACerts(context.Background(), f.scope)
	if err != nil {
		t.Fatal(err)
	}
	for _, line := range strings.Split(body, "\n") {
		if len(line) > 64 {
			t.Fatalf("line longer than 64 characters: %q", line)
		}
	}
	certs := pkcs7Certs(t, body)
	if len(certs) != 2 || !certs[0].Equal(f.int.cert) || !certs[1].Equal(f.root.cert) {
		t.Fatalf("certs = %d, want intermediate then root", len(certs))
	}
}

func TestCACertsRejections(t *testing.T) {
	f := newESTFixture(t, models.ConfigRecord{})
	f.deps.estAllowed = false
	_, err := f.svc.CACerts(context.Background(), f.scope)
	wantError(t, err, 400, "Failed to perform EST operation - caCerts due to plan restriction. Upgrade to the Enterprise plan.")

	f.deps.estAllowed = true
	f.deps.active[testCAID].ProjectID = "other"
	_, err = f.svc.CACerts(context.Background(), f.scope)
	wantError(t, err, 404, "Internal Certificate Authority with ID '"+testCAID.String()+"' not found")
}

func TestSimpleEnrollIssuesThroughSigner(t *testing.T) {
	f := newESTFixture(t, models.ConfigRecord{DisableBootstrapValidation: true})
	leaf := issue(t, "device", f.int, false, nil)
	f.deps.issued = leaf.cert.Raw
	csr := csrFor(t, "device", nil)
	body, err := f.enroll(csr, "", false)
	if err != nil {
		t.Fatal(err)
	}
	if certs := pkcs7Certs(t, body); len(certs) != 1 || !certs[0].Equal(leaf.cert) {
		t.Fatal("response is not the issued certificate")
	}
	if len(f.deps.signed) != 1 || f.deps.signed[0].CSR != csr || f.deps.signed[0].RenewalOf != nil {
		t.Fatalf("signed = %+v", f.deps.signed)
	}
}

func TestSimpleEnrollPlanRestriction(t *testing.T) {
	f := newESTFixture(t, models.ConfigRecord{DisableBootstrapValidation: true})
	f.deps.estAllowed = false
	_, err := f.enroll(csrFor(t, "device", nil), "", false)
	wantError(t, err, 400, "Failed to perform EST operation - simpleEnroll due to plan restriction. Upgrade to the Enterprise plan.")
	_, err = f.enroll(csrFor(t, "device", nil), "", true)
	wantError(t, err, 400, "Failed to perform EST operation - simpleReenroll due to plan restriction. Upgrade to the Enterprise plan.")
	if len(f.deps.signed) != 0 {
		t.Fatal("a refused request reached the signer")
	}
}

func TestSimpleEnrollBootstrapValidation(t *testing.T) {
	f := newESTFixture(t, models.ConfigRecord{})
	bootstrapCA := issue(t, "bootstrap", nil, true, nil)
	csr := csrFor(t, "device", nil)

	_, err := f.enroll(csr, "", false)
	wantError(t, err, 400, "Failed to parse certificate chain")

	f.deps.chainPEM = pemOf(bootstrapCA)
	_, err = f.enroll(csr, "", false)
	wantError(t, err, 401, "Missing client certificate")

	stranger := issue(t, "device", issue(t, "other", nil, true, nil), false, nil)
	_, err = f.enroll(csr, url.PathEscape(pemOf(stranger)), false)
	wantError(t, err, 400, "Invalid certificate chain")
	if len(f.deps.signed) != 0 {
		t.Fatal("a refused request reached the signer")
	}

	client := issue(t, "device", bootstrapCA, false, nil)
	f.deps.issued = client.cert.Raw
	if _, err := f.enroll(csr, url.PathEscape(pemOf(client)), false); err != nil {
		t.Fatal(err)
	}
}

func TestSimpleReenroll(t *testing.T) {
	f := newESTFixture(t, models.ConfigRecord{DisableBootstrapValidation: true})
	current := issue(t, "device", f.int, false, []string{"device.example.com"})
	clientCert := url.PathEscape(pemOf(current))
	f.deps.issued = current.cert.Raw

	_, err := f.enroll(csrFor(t, "device", []string{"device.example.com"}), "", true)
	wantError(t, err, 401, "Missing client certificate")

	stranger := issue(t, "device", issue(t, "other", nil, true, nil), false, []string{"device.example.com"})
	_, err = f.enroll(csrFor(t, "device", []string{"device.example.com"}), url.PathEscape(pemOf(stranger)), true)
	wantError(t, err, 400, "Invalid client certificate: unable to build a valid certificate chain")

	storedID := uuid.New()
	f.deps.stored = []service.StoredCertificate{{ID: storedID, ProfileID: &f.profileID, Revoked: true}}
	_, err = f.enroll(csrFor(t, "device", []string{"device.example.com"}), clientCert, true)
	wantError(t, err, 401, "Client certificate has been revoked")

	f.deps.stored = []service.StoredCertificate{{ID: storedID, ProfileID: &f.profileID, Deleted: true}}
	_, err = f.enroll(csrFor(t, "device", []string{"device.example.com"}), clientCert, true)
	wantError(t, err, 401, "Client certificate with serial number '"+models.SerialHex(current.cert.SerialNumber)+"' was deleted and can no longer be re-enrolled. Enroll a new certificate instead.")

	f.deps.stored = []service.StoredCertificate{{ID: storedID, ProfileID: &f.profileID}}
	_, err = f.enroll(csrFor(t, "other", []string{"device.example.com"}), clientCert, true)
	wantError(t, err, 400, "Subject mismatch")
	_, err = f.enroll(csrFor(t, "device", []string{"other.example.com"}), clientCert, true)
	wantError(t, err, 400, "Subject alternative names mismatch")
	if len(f.deps.signed) != 0 {
		t.Fatal("a refused request reached the signer")
	}

	if _, err := f.enroll(csrFor(t, "device", []string{"device.example.com"}), clientCert, true); err != nil {
		t.Fatal(err)
	}
	if got := f.deps.signed[0].RenewalOf; got == nil || *got != storedID {
		t.Fatalf("RenewalOf = %v, want %s", got, storedID)
	}

	otherProfile := uuid.New()
	f.deps.stored = []service.StoredCertificate{{ID: storedID, ProfileID: &otherProfile}}
	if _, err := f.enroll(csrFor(t, "device", []string{"device.example.com"}), clientCert, true); err != nil {
		t.Fatal(err)
	}
	if f.deps.signed[1].RenewalOf != nil {
		t.Fatal("a certificate of another profile must re-enroll as a new certificate")
	}
}

func TestSimpleReenrollAcceptsCommonNameCopySAN(t *testing.T) {
	f := newESTFixture(t, models.ConfigRecord{DisableBootstrapValidation: true})
	current := issue(t, "device.example.com", f.int, false, []string{"device.example.com"})
	f.deps.issued = current.cert.Raw
	if _, err := f.enroll(csrFor(t, "device.example.com", nil), url.PathEscape(pemOf(current)), true); err != nil {
		t.Fatal(err)
	}
}

func TestSelfSignedProfileIsRefused(t *testing.T) {
	svc, s := newService(t)
	id := uuid.New()
	s.PutProfile(models.Profile{ID: id, ProjectID: "p", EnrollmentType: "est", Config: config(t, true)})
	_, err := svc.CACerts(context.Background(), service.Scope{Identifier: id.String()})
	wantError(t, err, 400, "Self-signed certificates are not supported for EST enrollment")
}
