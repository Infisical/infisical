package models_test

import (
	"crypto/x509"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	identityauthtest "github.com/infisical/api/internal/domain/platform/identityauth/testing"
)

var clientAuth = []x509.ExtKeyUsage{x509.ExtKeyUsageClientAuth}

func tlsCertAuth(t *testing.T, s models.TLSCertSettings) *models.TLSCertAuth {
	t.Helper()
	return models.NewTLSCertAuth(uuid.NewString(), identityauthtest.NewPolicy(t), s, time.Now())
}

// verdictOf returns the refusal's reason code, "" for an accepted certificate.
func verdictOf(t *testing.T, a *models.TLSCertAuth, ca *identityauthtest.TestCert, chain ...*identityauthtest.TestCert) (reason, message string) {
	t.Helper()
	cert, refusal, err := a.VerifyClientCertificate(ca.PEM, identityauthtest.CertHeader(chain...), time.Now())
	if err != nil {
		t.Fatalf("VerifyClientCertificate: %v", err)
	}
	if refusal != nil {
		return refusal.ReasonCode, refusal.Message
	}
	if cert == nil {
		t.Fatal("accepted without a certificate")
	}
	return "", ""
}

func TestTLSCertDirectIssuer(t *testing.T) {
	ca := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "ca", CA: true, PathLen: -1})
	otherCA := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "ca", CA: true, PathLen: -1})
	leaf := func(spec identityauthtest.CertSpec) *identityauthtest.TestCert {
		return identityauthtest.MintCert(t, ca, &spec)
	}
	direct := tlsCertAuth(t, models.TLSCertSettings{})

	cases := []struct {
		name   string
		auth   *models.TLSCertAuth
		leaf   *identityauthtest.TestCert
		reason string
	}{
		{"a certificate the CA issued", direct, leaf(identityauthtest.CertSpec{CommonName: "web", ExtKeyUsage: clientAuth}), ""},
		{"a certificate with no extended key usage", direct, leaf(identityauthtest.CertSpec{CommonName: "web"}), ""},
		{"anyExtendedKeyUsage", direct, leaf(identityauthtest.CertSpec{CommonName: "web", ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}}), ""},
		{"a serverAuth-only certificate", direct,
			leaf(identityauthtest.CertSpec{CommonName: "web", ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}}), "client_auth_usage_not_allowed"},
		{"a certificate another CA issued", direct, identityauthtest.MintCert(t, otherCA, &identityauthtest.CertSpec{CommonName: "web"}), "ca_verification_failed"},
		{"the CA certificate itself", direct, ca, "ca_certificate_not_allowed"},
		{"an expired certificate", direct,
			leaf(identityauthtest.CertSpec{CommonName: "web", NotBefore: time.Now().Add(-2 * time.Hour), NotAfter: time.Now().Add(-time.Hour)}), "certificate_expired"},
		{"a certificate not yet valid", direct,
			leaf(identityauthtest.CertSpec{CommonName: "web", NotBefore: time.Now().Add(time.Hour), NotAfter: time.Now().Add(2 * time.Hour)}), "certificate_not_yet_valid"},
		{"a common name on the allow list", tlsCertAuth(t, models.TLSCertSettings{AllowedCommonNames: ptr("api,web")}), leaf(identityauthtest.CertSpec{CommonName: "web"}), ""},
		{"a common name off the allow list", tlsCertAuth(t, models.TLSCertSettings{AllowedCommonNames: ptr("api,web")}),
			leaf(identityauthtest.CertSpec{CommonName: "worker"}), "common_name_not_allowed"},
		{"a DNS SAN matched without case", tlsCertAuth(t, models.TLSCertSettings{AllowedSubjectAltNames: []string{" Web.Example.com "}}),
			leaf(identityauthtest.CertSpec{CommonName: "web", DNSNames: []string{"web.example.COM"}}), ""},
		{"a URI SAN matched by a URL: entry", tlsCertAuth(t, models.TLSCertSettings{AllowedSubjectAltNames: []string{"URL:spiffe://example.com/web"}}),
			leaf(identityauthtest.CertSpec{CommonName: "web", URIs: []string{"spiffe://example.com/web"}}), ""},
		{"a bare entry is a DNS name and does not match a URI SAN", tlsCertAuth(t, models.TLSCertSettings{AllowedSubjectAltNames: []string{"spiffe://example.com/web"}}),
			leaf(identityauthtest.CertSpec{CommonName: "web", URIs: []string{"spiffe://example.com/web"}}), "subject_alt_name_not_allowed"},
		{"an email SAN whose local part differs in case", tlsCertAuth(t, models.TLSCertSettings{AllowedSubjectAltNames: []string{"EMAIL:Svc@example.com"}}),
			leaf(identityauthtest.CertSpec{CommonName: "web", Emails: []string{"svc@example.com"}}), "subject_alt_name_not_allowed"},
		{"an email SAN whose domain differs in case", tlsCertAuth(t, models.TLSCertSettings{AllowedSubjectAltNames: []string{"EMAIL:svc@Example.COM"}}),
			leaf(identityauthtest.CertSpec{CommonName: "web", Emails: []string{"svc@example.com"}}), ""},
		{"a certificate without SANs against a SAN allow list", tlsCertAuth(t, models.TLSCertSettings{AllowedSubjectAltNames: []string{"DNS:web.example.com"}}),
			leaf(identityauthtest.CertSpec{CommonName: "web"}), "subject_alt_name_not_allowed"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if reason, _ := verdictOf(t, tc.auth, ca, tc.leaf); reason != tc.reason {
				t.Fatalf("reason = %q, want %q", reason, tc.reason)
			}
		})
	}

	t.Run("a leaf outside the CA's permitted namespace", func(t *testing.T) {
		constrained := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "ca", CA: true, PathLen: -1, PermittedDNSDomains: []string{"example.com"}})
		inside := identityauthtest.MintCert(t, constrained, &identityauthtest.CertSpec{CommonName: "web", DNSNames: []string{"web.example.com"}})
		outside := identityauthtest.MintCert(t, constrained, &identityauthtest.CertSpec{CommonName: "web", DNSNames: []string{"web.example.com", "web.other.com"}})
		if reason, _ := verdictOf(t, direct, constrained, inside); reason != "" {
			t.Fatalf("inside: %q", reason)
		}
		if reason, _ := verdictOf(t, direct, constrained, outside); reason != "name_constraint_violation" {
			t.Fatalf("outside: %q", reason)
		}
	})

	t.Run("an intermediate-issued leaf is not issued by the CA, with or without its intermediate", func(t *testing.T) {
		intermediate := leaf(identityauthtest.CertSpec{CommonName: "intermediate", CA: true, PathLen: -1})
		deep := identityauthtest.MintCert(t, intermediate, &identityauthtest.CertSpec{CommonName: "web"})
		reason, message := verdictOf(t, direct, ca, deep, intermediate)
		if reason != "ca_verification_failed" || message != "Access denied: Certificate not issued by the provided CA." {
			t.Fatalf("%q %q", reason, message)
		}
	})
}

func TestTLSCertTrustAnchor(t *testing.T) {
	root := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "root", CA: true, PathLen: -1})
	intermediate := identityauthtest.MintCert(t, root, &identityauthtest.CertSpec{CommonName: "intermediate", CA: true, PathLen: -1})
	leaf := identityauthtest.MintCert(t, intermediate, &identityauthtest.CertSpec{CommonName: "web", ExtKeyUsage: clientAuth})
	chained := tlsCertAuth(t, models.TLSCertSettings{VerifyChain: true})

	t.Run("a leaf presented with its intermediate", func(t *testing.T) {
		if reason, _ := verdictOf(t, chained, root, leaf, intermediate); reason != "" {
			t.Fatalf("reason = %q", reason)
		}
	})
	t.Run("a leaf the anchor issued directly", func(t *testing.T) {
		if reason, _ := verdictOf(t, chained, intermediate, leaf); reason != "" {
			t.Fatalf("reason = %q", reason)
		}
	})
	t.Run("a missing intermediate is named in the refusal", func(t *testing.T) {
		reason, message := verdictOf(t, chained, root, leaf)
		want := "Access denied: Certificate chain could not be validated against the provided CA. No intermediate certificates were forwarded with the client certificate. If an intermediate CA issued it, the proxy must forward the intermediates too."
		if reason != "ca_verification_failed" || message != want {
			t.Fatalf("%q %q", reason, message)
		}
	})
	t.Run("a chain to another root, and a forged intermediate beside the valid one", func(t *testing.T) {
		otherRoot := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "root", CA: true, PathLen: -1})
		forged := identityauthtest.MintCert(t, otherRoot, &identityauthtest.CertSpec{CommonName: "intermediate", CA: true, PathLen: -1})
		if reason, _ := verdictOf(t, chained, otherRoot, leaf, intermediate); reason != "ca_verification_failed" {
			t.Fatalf("other root: %q", reason)
		}
		if reason, _ := verdictOf(t, chained, root, leaf, forged, intermediate); reason != "" {
			t.Fatalf("forged beside valid: %q", reason)
		}
	})
	t.Run("an anchor that is not a CA", func(t *testing.T) {
		notCA := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "anchor"})
		signed := identityauthtest.MintCert(t, notCA, &identityauthtest.CertSpec{CommonName: "web"})
		if reason, _ := verdictOf(t, chained, notCA, signed); reason != "ca_verification_failed" {
			t.Fatalf("reason = %q", reason)
		}
	})
	t.Run("an intermediate whose key usage omits certificate signing", func(t *testing.T) {
		weak := identityauthtest.MintCert(t, root, &identityauthtest.CertSpec{CommonName: "weak", CA: true, PathLen: -1, KeyUsage: x509.KeyUsageDigitalSignature})
		signed := identityauthtest.MintCert(t, weak, &identityauthtest.CertSpec{CommonName: "web"})
		if reason, _ := verdictOf(t, chained, root, signed, weak); reason != "ca_verification_failed" {
			t.Fatalf("reason = %q", reason)
		}
	})
	t.Run("a serverAuth-only intermediate", func(t *testing.T) {
		serverOnly := identityauthtest.MintCert(t, root, &identityauthtest.CertSpec{
			CommonName: "server-only", CA: true, PathLen: -1, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth},
		})
		signed := identityauthtest.MintCert(t, serverOnly, &identityauthtest.CertSpec{CommonName: "web", ExtKeyUsage: clientAuth})
		if reason, _ := verdictOf(t, chained, root, signed, serverOnly); reason != "issuer_client_auth_usage_not_allowed" {
			t.Fatalf("reason = %q", reason)
		}
	})
	t.Run("an expired intermediate", func(t *testing.T) {
		expired := identityauthtest.MintCert(t, root, &identityauthtest.CertSpec{
			CommonName: "expired", CA: true, PathLen: -1, NotBefore: time.Now().Add(-2 * time.Hour), NotAfter: time.Now().Add(-time.Hour),
		})
		signed := identityauthtest.MintCert(t, expired, &identityauthtest.CertSpec{CommonName: "web"})
		if reason, _ := verdictOf(t, chained, root, signed, expired); reason != "issuer_certificate_expired" {
			t.Fatalf("reason = %q", reason)
		}
	})
	t.Run("a chain deeper than a path length permits, and a leaf directly under a pathLen 0 CA", func(t *testing.T) {
		shallowRoot := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "root", CA: true, PathLen: 0})
		sub := identityauthtest.MintCert(t, shallowRoot, &identityauthtest.CertSpec{CommonName: "sub", CA: true, PathLen: -1})
		deep := identityauthtest.MintCert(t, sub, &identityauthtest.CertSpec{CommonName: "web"})
		if reason, _ := verdictOf(t, chained, shallowRoot, deep, sub); reason != "path_length_exceeded" {
			t.Fatalf("deep: %q", reason)
		}
		direct := identityauthtest.MintCert(t, shallowRoot, &identityauthtest.CertSpec{CommonName: "web"})
		if reason, _ := verdictOf(t, chained, shallowRoot, direct); reason != "" {
			t.Fatalf("direct: %q", reason)
		}
	})
	t.Run("name constraints of every CA on the path apply", func(t *testing.T) {
		wide := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "root", CA: true, PathLen: -1, PermittedDNSDomains: []string{"example.com"}})
		narrow := identityauthtest.MintCert(t, wide, &identityauthtest.CertSpec{CommonName: "sub", CA: true, PathLen: -1, PermittedDNSDomains: []string{"svc.example.com"}})
		onlyWide := identityauthtest.MintCert(t, narrow, &identityauthtest.CertSpec{CommonName: "web", DNSNames: []string{"web.example.com"}})
		both := identityauthtest.MintCert(t, narrow, &identityauthtest.CertSpec{CommonName: "web", DNSNames: []string{"web.svc.example.com"}})
		if reason, _ := verdictOf(t, chained, wide, onlyWide, narrow); reason != "name_constraint_violation" {
			t.Fatalf("only the wider CA permits: %q", reason)
		}
		if reason, _ := verdictOf(t, chained, wide, both, narrow); reason != "" {
			t.Fatalf("every CA permits: %q", reason)
		}
	})
	t.Run("a cross-signed path that satisfies the constraints is found past one that does not", func(t *testing.T) {
		shallowRoot := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "root", CA: true, PathLen: 1})
		issuing := identityauthtest.MintCert(t, shallowRoot, &identityauthtest.CertSpec{CommonName: "issuing", CA: true, PathLen: -1})
		bridge := identityauthtest.MintCert(t, shallowRoot, &identityauthtest.CertSpec{CommonName: "bridge", CA: true, PathLen: -1})
		middle := identityauthtest.MintCert(t, bridge, &identityauthtest.CertSpec{CommonName: "middle", CA: true, PathLen: -1})
		crossSigned := identityauthtest.MintCert(t, middle, &identityauthtest.CertSpec{CommonName: "issuing", CA: true, PathLen: -1, Key: issuing})
		signed := identityauthtest.MintCert(t, issuing, &identityauthtest.CertSpec{CommonName: "web"})
		if reason, _ := verdictOf(t, chained, shallowRoot, signed, crossSigned, middle, bridge, issuing); reason != "" {
			t.Fatalf("with the short path: %q", reason)
		}
		if reason, _ := verdictOf(t, chained, shallowRoot, signed, crossSigned, middle, bridge); reason != "path_length_exceeded" {
			t.Fatalf("only the long path: %q", reason)
		}
	})
}

func TestTLSCertMalformedMaterial(t *testing.T) {
	ca := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "ca", CA: true, PathLen: -1})
	leaf := identityauthtest.MintCert(t, ca, &identityauthtest.CertSpec{CommonName: "web"})
	garbage := "-----BEGIN CERTIFICATE-----\nbm90IGEgY2VydGlmaWNhdGU=\n-----END CERTIFICATE-----\n"

	a := tlsCertAuth(t, models.TLSCertSettings{VerifyChain: true})
	if _, _, err := a.VerifyClientCertificate(ca.PEM, "%E0%A4%A", time.Now()); err == nil ||
		err.Error() != "Malformed client certificate header: the value is not valid URL-encoded data. The TLS-terminating proxy must URL-encode the certificate chain it forwards." {
		t.Fatalf("not URL-encoded: %v", err)
	}
	if _, _, err := a.VerifyClientCertificate(ca.PEM, "no-certificate-here", time.Now()); err == nil || err.Error() != "Missing client certificate" {
		t.Fatalf("no certificate: %v", err)
	}
	_, refusal, err := a.VerifyClientCertificate(ca.PEM, garbage, time.Now())
	if err != nil || refusal == nil || refusal.Message != "Access denied: the client certificate could not be decoded." {
		t.Fatalf("undecodable leaf: %+v, %v", refusal, err)
	}
	_, refusal, err = a.VerifyClientCertificate(ca.PEM, leaf.PEM+garbage, time.Now())
	if err != nil || refusal == nil || refusal.Message != "Access denied: a CA certificate in the presented chain could not be decoded." {
		t.Fatalf("undecodable chain certificate: %+v, %v", refusal, err)
	}
}

func TestTLSCertCAUsability(t *testing.T) {
	now := time.Now()
	usable := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "ca", CA: true, PathLen: -1})
	notYetValid := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "ca", CA: true, PathLen: -1, NotBefore: now.Add(time.Hour), NotAfter: now.Add(2 * time.Hour)})
	expiry := time.Date(2020, 1, 2, 3, 4, 5, 0, time.UTC)
	expired := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "ca", CA: true, PathLen: -1, NotBefore: expiry.Add(-time.Hour), NotAfter: expiry})
	serverOnly := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "ca", CA: true, PathLen: -1, ExtKeyUsage: []x509.ExtKeyUsage{x509.ExtKeyUsageServerAuth}})

	cases := []struct{ name, pem, message string }{
		{"a usable CA", usable.PEM, ""},
		{"a CA being pre-provisioned", notYetValid.PEM, ""},
		{"not a certificate", "nope", "CA certificate could not be read. Provide a PEM-encoded X.509 certificate."},
		{"an expired CA", expired.PEM, "CA certificate expired on 2020-01-02T03:04:05.000Z. Provide a CA certificate that is still valid."},
		{"a CA that may not issue for client authentication", serverOnly.PEM,
			"CA certificate's extended key usage does not include client authentication, so no certificate it issues could be used to log in. Provide a CA certificate that permits client authentication."},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			err := models.AssertCACertificateUsable(tc.pem, now)
			if (err == nil) != (tc.message == "") || (err != nil && err.Error() != tc.message) {
				t.Fatalf("err = %v, want %q", err, tc.message)
			}
		})
	}
	if !models.IsSameCACertificate(usable.PEM, " "+usable.PEM[:40]+"\r\n"+usable.PEM[40:]) || models.IsSameCACertificate(usable.PEM, expired.PEM) {
		t.Fatal("IsSameCACertificate")
	}
}

func TestTLSCertUpdateAndBinding(t *testing.T) {
	ca := identityauthtest.MintCert(t, nil, &identityauthtest.CertSpec{CommonName: "ca", CA: true, PathLen: -1})
	a := tlsCertAuth(t, models.TLSCertSettings{AllowedCommonNames: ptr("web"), AllowedSubjectAltNames: []string{"DNS:web"}})
	if a.ConfirmationFor(ca.Cert) != nil {
		t.Fatal("an unbound config confirmed a certificate")
	}
	on := true
	if !a.Update(&models.TLSCertChanges{BindTokenToCertificate: &on}, a.Policy()) {
		t.Fatal("turning binding on was not reported")
	}
	if a.Update(&models.TLSCertChanges{BindTokenToCertificate: &on}, a.Policy()) {
		t.Fatal("saving binding again was reported as turning it on")
	}
	if cnf := a.ConfirmationFor(ca.Cert); len(cnf["x5t#S256"]) != 43 {
		t.Fatalf("cnf = %v", cnf)
	}
	a.Update(&models.TLSCertChanges{ClearAllowedCommonNames: true}, a.Policy())
	if rec := a.Record(); rec.AllowedCommonNames != nil || len(rec.AllowedSubjectAltNames) != 1 {
		t.Fatalf("after clearing common names: %+v", rec.TLSCertSettings)
	}
	a.Update(&models.TLSCertChanges{AllowedSubjectAltNames: []string{}}, a.Policy())
	if rec := a.Record(); rec.AllowedSubjectAltNames != nil {
		t.Fatalf("an empty SAN list did not clear: %+v", rec.TLSCertSettings)
	}
}

func TestAllowedSubjectAltNameEntries(t *testing.T) {
	for entry, valid := range map[string]bool{
		"web.example.com": true, "DNS:web.example.com": true, "uri:spiffe://example.com/web": true, "URL:https://example.com": true,
		"IP:10.0.0.1": true, "EMAIL:svc@example.com": true,
		"spiffe://example.com/web": false, "2001:db8::1": false, "": false, "  ": false,
	} {
		if models.IsValidAllowedSubjectAltName(entry) != valid {
			t.Errorf("IsValidAllowedSubjectAltName(%q) != %v", entry, valid)
		}
	}
	if models.SerializeAllowedSubjectAltNames(nil) != nil || *models.SerializeAllowedSubjectAltNames([]string{"DNS:a", "b"}) != `["DNS:a","b"]` {
		t.Fatal("SerializeAllowedSubjectAltNames")
	}
	if got := models.ParseAllowedSubjectAltNames(ptr(`["DNS:a","b"]`)); len(got) != 2 || got[1] != "b" {
		t.Fatalf("parse = %v", got)
	}
	if models.ParseAllowedSubjectAltNames(ptr("not json")) != nil || models.ParseAllowedSubjectAltNames(nil) != nil {
		t.Fatal("unreadable text must restrict nothing")
	}
}

func ptr[T any](v T) *T { return &v }
