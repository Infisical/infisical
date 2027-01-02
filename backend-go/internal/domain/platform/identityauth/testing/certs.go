package identityauthtest

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/pem"
	"math/big"
	"net/url"
	"testing"
	"time"
)

// TestCert is a certificate minted for a test, with the key that signs what it issues.
type TestCert struct {
	Cert *x509.Certificate
	PEM  string
	key  *ecdsa.PrivateKey
}

// CertSpec describes a certificate to mint. Zero NotBefore/NotAfter mean valid for a day around
// now; PathLen < 0 means no path length constraint.
type CertSpec struct {
	CommonName          string
	CA                  bool
	PathLen             int
	KeyUsage            x509.KeyUsage
	ExtKeyUsage         []x509.ExtKeyUsage
	DNSNames            []string
	URIs                []string
	Emails              []string
	PermittedDNSDomains []string
	ExcludedDNSDomains  []string
	PermittedURIDomains []string
	NotBefore, NotAfter time.Time
	// Key reuses another certificate's key, for a cross-signed CA.
	Key *TestCert
}

// MintCert issues a certificate from issuer, or a self-signed one when issuer is nil.
func MintCert(t *testing.T, issuer *TestCert, spec *CertSpec) *TestCert {
	t.Helper()
	var key *ecdsa.PrivateKey
	if spec.Key != nil {
		key = spec.Key.key
	} else {
		var err error
		if key, err = ecdsa.GenerateKey(elliptic.P256(), rand.Reader); err != nil {
			t.Fatalf("generate key: %v", err)
		}
	}
	serial, err := rand.Int(rand.Reader, big.NewInt(1<<62))
	if err != nil {
		t.Fatalf("serial: %v", err)
	}
	template := &x509.Certificate{
		SerialNumber: serial, Subject: pkix.Name{CommonName: spec.CommonName},
		NotBefore: spec.NotBefore, NotAfter: spec.NotAfter,
		KeyUsage: spec.KeyUsage, ExtKeyUsage: spec.ExtKeyUsage,
		DNSNames: spec.DNSNames, EmailAddresses: spec.Emails,
		PermittedDNSDomains: spec.PermittedDNSDomains, ExcludedDNSDomains: spec.ExcludedDNSDomains,
		PermittedURIDomains:         spec.PermittedURIDomains,
		PermittedDNSDomainsCritical: len(spec.PermittedDNSDomains)+len(spec.ExcludedDNSDomains)+len(spec.PermittedURIDomains) > 0,
	}
	if template.NotBefore.IsZero() {
		template.NotBefore = time.Now().Add(-time.Hour)
	}
	if template.NotAfter.IsZero() {
		template.NotAfter = time.Now().Add(24 * time.Hour)
	}
	if spec.CA {
		template.BasicConstraintsValid, template.IsCA = true, true
		template.MaxPathLen, template.MaxPathLenZero = -1, false
		if spec.PathLen >= 0 {
			template.MaxPathLen, template.MaxPathLenZero = spec.PathLen, spec.PathLen == 0
		}
	}
	for _, raw := range spec.URIs {
		uri, err := url.Parse(raw)
		if err != nil {
			t.Fatalf("uri %q: %v", raw, err)
		}
		template.URIs = append(template.URIs, uri)
	}
	parent, signer := template, key
	if issuer != nil {
		parent, signer = issuer.Cert, issuer.key
	}
	der, err := x509.CreateCertificate(rand.Reader, template, parent, &key.PublicKey, signer)
	if err != nil {
		t.Fatalf("create certificate: %v", err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("parse certificate: %v", err)
	}
	return &TestCert{Cert: cert, key: key, PEM: string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}))}
}

// CertHeader is the client certificate header a TLS-terminating proxy forwards: the chain's PEMs,
// leaf first, percent-encoded.
func CertHeader(chain ...*TestCert) string {
	pems := ""
	for _, cert := range chain {
		pems += cert.PEM
	}
	return url.PathEscape(pems)
}
