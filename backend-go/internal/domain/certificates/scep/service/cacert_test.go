package service_test

import (
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"io"
	"log/slog"
	"math/big"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/scep/models"
	"github.com/infisical/api/internal/domain/certificates/scep/service"
	sceptest "github.com/infisical/api/internal/domain/certificates/scep/testing"
)

type fakeCAs struct{ cas map[uuid.UUID]*service.CA }

func (f fakeCAs) FindCA(_ context.Context, id uuid.UUID) (*service.CA, error) { return f.cas[id], nil }

type fakePlans struct{ allowed bool }

func (f *fakePlans) AllowsSCEP(context.Context, string) (bool, error) { return f.allowed, nil }

func selfSigned(t *testing.T, name string) *x509.Certificate {
	t.Helper()
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: name},
		NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour), IsCA: true, BasicConstraintsValid: true}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert, _ := x509.ParseCertificate(der)
	return cert
}

func pemOf(cert *x509.Certificate) string {
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: cert.Raw}))
}

func bundleCerts(t *testing.T, bundle []byte) []*x509.Certificate {
	t.Helper()
	var ci struct {
		ContentType asn1.ObjectIdentifier
		Content     asn1.RawValue `asn1:"explicit,tag:0"`
	}
	if _, err := asn1.Unmarshal(bundle, &ci); err != nil {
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

func TestCACert(t *testing.T) {
	store := sceptest.NewFakeStore()
	caID, profileID, configID := uuid.New(), uuid.New(), uuid.New()
	ra, caCert, root := selfSigned(t, "ra"), selfSigned(t, "ca"), selfSigned(t, "root")
	cas := fakeCAs{cas: map[uuid.UUID]*service.CA{}}
	plans := &fakePlans{allowed: true}
	svc := service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &service.Deps{Store: store, CAs: cas, Plans: plans})
	scope := service.Scope{ProfileID: profileID}
	get := func() ([]byte, error) { return svc.CACert(context.Background(), scope) }

	_, err := get()
	wantError(t, err, 404, "Certificate profile not found")
	store.PutProfile(models.Profile{ID: profileID, ProjectID: "p", EnrollmentType: "api", ConfigID: &configID, CaID: &caID})
	_, err = get()
	wantError(t, err, 400, "Profile is not configured for SCEP enrollment")
	store.PutProfile(models.Profile{ID: profileID, ProjectID: "p", EnrollmentType: "scep"})
	_, err = get()
	wantError(t, err, 400, "SCEP enrollment not configured for this profile")
	store.PutProfile(models.Profile{ID: profileID, ProjectID: "p", EnrollmentType: "scep", ConfigID: &configID})
	_, err = get()
	wantError(t, err, 400, "SCEP enrollment requires a Certificate Authority")
	store.PutProfile(models.Profile{ID: profileID, ProjectID: "p", EnrollmentType: "scep", ConfigID: &configID, CaID: &caID})
	_, err = get()
	wantError(t, err, 404, "Certificate Authority not found")
	cas.cas[caID] = &service.CA{ProjectID: "other", Internal: true}
	_, err = get()
	wantError(t, err, 404, "Certificate Authority not found")
	cas.cas[caID] = &service.CA{ProjectID: "p", Internal: true, Certificate: caCert.Raw, ChainPEM: pemOf(root)}
	_, err = get()
	wantError(t, err, 404, "SCEP configuration not found")
	store.PutConfig(models.Config{ID: configID, RACertificate: pemOf(ra), IncludeCACertInResponse: true})
	plans.allowed = false
	_, err = get()
	wantError(t, err, 400, "Failed to perform SCEP operation due to plan restriction. Upgrade to the Enterprise plan.")
	plans.allowed = true
	cas.cas[caID].Unsupported = true
	_, err = get()
	wantError(t, err, 400, "SCEP enrollment is not available for this profile.")
	cas.cas[caID].Unsupported = false

	bundle, err := get()
	if err != nil {
		t.Fatal(err)
	}
	certs := bundleCerts(t, bundle)
	if len(certs) != 3 || !certs[0].Equal(ra) || !certs[1].Equal(caCert) || !certs[2].Equal(root) {
		t.Fatalf("bundle has %d certs, want RA, CA, root", len(certs))
	}

	store.PutConfig(models.Config{ID: configID, RACertificate: pemOf(ra), IncludeCACertInResponse: false})
	bundle, _ = get()
	if certs := bundleCerts(t, bundle); len(certs) != 1 || !certs[0].Equal(ra) {
		t.Fatal("without includeCaCertInResponse only the RA certificate is returned")
	}
	store.PutConfig(models.Config{ID: configID, RACertificate: pemOf(ra), IncludeCACertInResponse: true})
	cas.cas[caID] = &service.CA{ProjectID: "p", Internal: false}
	bundle, _ = get()
	if certs := bundleCerts(t, bundle); len(certs) != 1 {
		t.Fatal("an external CA returns only the RA certificate")
	}
}
