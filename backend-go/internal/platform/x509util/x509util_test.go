package x509util

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/base64"
	"errors"
	"math/big"
	"net/http"
	"strings"
	"testing"
	"time"
)

func selfSigned(t *testing.T, parts DNParts, isCA bool, maxPath int) (*x509.Certificate, []byte) {
	t.Helper()
	key, err := GenerateKey(KeyECDSAP256)
	if err != nil {
		t.Fatal(err)
	}
	name, err := BuildName(parts)
	if err != nil {
		t.Fatal(err)
	}
	subject, err := name.DER()
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{
		SerialNumber: big.NewInt(1), RawSubject: subject, NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour),
		BasicConstraintsValid: true, IsCA: isCA, MaxPathLen: maxPath, MaxPathLenZero: maxPath == 0,
	}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, key.Public(), key)
	if err != nil {
		t.Fatal(err)
	}
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatal(err)
	}
	return cert, der
}

func TestBuildNameOrderAndString(t *testing.T) {
	name, err := BuildName(DNParts{CommonName: "Root CA", Organization: "Acme, Inc.", OU: "PKI", Country: "US", Province: "CA", Locality: "SF", DomainComponents: []string{"example", "com"}})
	if err != nil {
		t.Fatal(err)
	}
	want := `DC=com, DC=example, C=US, O=Acme\, Inc., OU=PKI, ST=CA, CN=Root CA, L=SF`
	if got := name.String(); got != want {
		t.Fatalf("String() = %q, want %q", got, want)
	}
	parsed, err := ParseName(want)
	if err != nil {
		t.Fatal(err)
	}
	if parsed.String() != want {
		t.Fatalf("round trip = %q", parsed.String())
	}
	if p := parsed.Parts(); p.Organization != "Acme, Inc." || p.CommonName != "Root CA" || strings.Join(p.DomainComponents, ".") != "example.com" {
		t.Fatalf("Parts() = %+v", p)
	}
}

func TestBuildNameSkipsEmptyAndRejectsNonASCIIDomainComponent(t *testing.T) {
	name, err := BuildName(DNParts{CommonName: "only"})
	if err != nil || name.String() != "CN=only" {
		t.Fatalf("got %v %v", name, err)
	}
	if _, err := BuildName(DNParts{DomainComponents: []string{"exämple"}}); err == nil {
		t.Fatal("expected non-ASCII domain component to be refused")
	}
}

func TestEscapeValue(t *testing.T) {
	cases := map[string]string{
		"#lead":      `\#lead`,
		" lead":      `\ lead`,
		"trail ":     `trail\ `,
		`a+b;c<d>"e`: `a\+b\;c\<d\>\"e`,
		"a\nb\nc":    "a\\0Ab\nc",
	}
	for in, want := range cases {
		if got := escapeValue(in); got != want {
			t.Errorf("escapeValue(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestNameStringTypesMatchPeculiar(t *testing.T) {
	cert, _ := selfSigned(t, DNParts{CommonName: "plain", Organization: "ünïcode", DomainComponents: []string{"com"}}, true, -1)
	var seq pkix.RDNSequence
	if _, err := asn1.Unmarshal(cert.RawSubject, &seq); err != nil {
		t.Fatal(err)
	}
	name, err := NameFromDER(cert.RawSubject)
	if err != nil {
		t.Fatal(err)
	}
	if name.String() != "DC=com, O=ünïcode, CN=plain" {
		t.Fatalf("String() = %q", name.String())
	}
}

func TestNewSerialNumber(t *testing.T) {
	for i := 0; i < 50; i++ {
		s, err := NewSerialNumber()
		if err != nil {
			t.Fatal(err)
		}
		if len(s) != 40 || s[0] > '7' || strings.HasPrefix(s, "00") {
			t.Fatalf("serial %q is not a positive 20-byte hex value", s)
		}
		n, ok := SerialToBigInt(s)
		if !ok || SerialToHex(n) != s {
			t.Fatalf("serial %q does not round trip", s)
		}
	}
}

func TestExtractCertificatesFromChain(t *testing.T) {
	_, der := selfSigned(t, DNParts{CommonName: "a"}, true, -1)
	one := CertificatePEM(der)
	got, err := ExtractCertificatesFromChain(one)
	if err != nil || len(got) != 1 || got[0] != one {
		t.Fatalf("single: %v %v", got, err)
	}
	got, err = ExtractCertificatesFromChain(one + "\n" + one + "\n" + one)
	if err != nil || len(got) != 3 {
		t.Fatalf("multiple: %v %v", got, err)
	}
	if _, err := ExtractCertificatesFromChain(""); !errors.Is(err, ErrEmptyChain) {
		t.Fatalf("empty: %v", err)
	}
	if _, err := ExtractCertificatesFromChain("-----BEGIN CERTIFICATE-----abc"); !errors.Is(err, ErrUnterminatedPEM) {
		t.Fatalf("unterminated: %v", err)
	}
	if _, err := ExtractCertificatesFromChain("garbage"); !errors.Is(err, ErrNoCertificates) {
		t.Fatalf("none: %v", err)
	}
}

func TestImportMismatches(t *testing.T) {
	cert, _ := selfSigned(t, DNParts{CommonName: "CA", Organization: "Acme"}, true, 1)
	one := 1
	if m := ImportMismatches(cert, CAConfig{CommonName: "CA", Organization: "Acme", MaxPathLength: &one}); len(m) != 0 {
		t.Fatalf("unexpected mismatches %v", m)
	}
	zero := 0
	m := ImportMismatches(cert, CAConfig{CommonName: "Other", MaxPathLength: &zero})
	want := "Imported certificate does not match CA configuration: Common Name (CN) mismatch (expected 'Other', got 'CA'); Path length mismatch (expected 0, got 1)"
	if ImportMismatchMessage(m) != want {
		t.Fatalf("message = %q", ImportMismatchMessage(m))
	}
	leaf, _ := selfSigned(t, DNParts{CommonName: "leaf"}, false, -1)
	if m := ImportMismatches(leaf, CAConfig{}); len(m) != 1 || !strings.Contains(m[0], "not a CA certificate") {
		t.Fatalf("leaf mismatches %v", m)
	}
}

func TestReadClientCertificateHeader(t *testing.T) {
	_, leafDER := selfSigned(t, DNParts{CommonName: "leaf"}, false, -1)
	_, caDER := selfSigned(t, DNParts{CommonName: "ca"}, true, -1)
	leaf := ":" + base64.StdEncoding.EncodeToString(leafDER) + ":"
	chain := ":" + base64.StdEncoding.EncodeToString(caDER) + ":"

	if _, ok := ReadClientCertificateHeader(http.Header{}, "X-Client-Cert", ""); ok {
		t.Fatal("absent header should not be read")
	}
	h := http.Header{}
	h.Set("X-Client-Cert", "-----BEGIN%20CERTIFICATE-----")
	if got, _ := ReadClientCertificateHeader(h, "x-client-cert", ""); got != "-----BEGIN%20CERTIFICATE-----" {
		t.Fatalf("URL-encoded PEM changed: %q", got)
	}
	h.Set("X-Client-Cert", leaf)
	h.Set("X-Client-Cert-Chain", chain)
	got, _ := ReadClientCertificateHeader(h, "X-CLIENT-CERT", "x-client-cert-chain")
	certs, ok := ParsePEMCertificateChain(got)
	if !ok || len(certs) != 2 || string(certs[0].Raw) != string(leafDER) || string(certs[1].Raw) != string(caDER) {
		t.Fatalf("RFC 9440 chain not converted: %q", got)
	}
	if got, _ := ReadClientCertificateHeader(h, "X-Client-Cert", ""); len(SplitPEMChain(got)) != 1 {
		t.Fatal("chain header must be ignored when not configured")
	}
	h.Set("X-Client-Cert-Chain", "")
	if got, _ := ReadClientCertificateHeader(h, "X-Client-Cert", "X-Client-Cert-Chain"); len(SplitPEMChain(got)) != 1 {
		t.Fatal("empty chain header means no intermediates")
	}
	h.Set("X-Client-Cert", ":not base64!:")
	if got, _ := ReadClientCertificateHeader(h, "X-Client-Cert", ""); got != ":not base64!:" {
		t.Fatalf("malformed value should be returned unchanged, got %q", got)
	}
}

func TestParseCertificatePEMCheckedNamesSignatureAlgorithmMismatch(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	tmpl := &x509.Certificate{SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "tampered"}, NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tmpl, tmpl, key.Public(), key)
	if err != nil {
		t.Fatal(err)
	}
	if _, err := ParseCertificatePEMChecked(CertificatePEM(der)); err != nil {
		t.Fatalf("untouched certificate: %v", err)
	}
	sha256OID := []byte{0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x02}
	sha384OID := []byte{0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x04, 0x03, 0x03}
	last := bytes.LastIndex(der, sha256OID)
	tampered := append(append(append([]byte{}, der[:last]...), sha384OID...), der[last+len(sha256OID):]...)
	_, err = ParseCertificatePEMChecked(CertificatePEM(tampered))
	var mismatch *SignatureAlgorithmMismatchError
	if !errors.As(err, &mismatch) || mismatch.Subject != "CN=tampered" {
		t.Fatalf("tampered certificate: %v", err)
	}
}
