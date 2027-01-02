package models

import (
	"bytes"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
)

func TestAltNameTypeOf(t *testing.T) {
	cases := map[string]AltNameType{
		"10.0.0.1": AltNameIP, "::1": AltNameIP, "kmip.example.com": AltNameDNS, "localhost": AltNameDNS,
		"*.example.com": AltNameDNS, "admin@example.com": "", "": "", "has space.com": "", "-bad.example.com": "",
	}
	for name, want := range cases {
		got, ok := AltNameTypeOf(name)
		if got != want || ok != (want != "") {
			t.Errorf("AltNameTypeOf(%q) = %q, %v; want %q", name, got, ok, want)
		}
	}
}

func TestNormalizeHostnamesOrIPs(t *testing.T) {
	got, err := NormalizeHostnamesOrIPs(" localhost ,10.0.0.1,kmip.example.com ")
	if err != nil || got != "localhost, 10.0.0.1, kmip.example.com" {
		t.Fatalf("got %q, %v", got, err)
	}
	if got, err := NormalizeHostnamesOrIPs("  "); err != nil || got != "" {
		t.Fatalf("empty list: %q, %v", got, err)
	}
	if _, err := NormalizeHostnamesOrIPs("kmip.example.com, admin@example.com"); err == nil || err.Error() != HostnamesOrIPsMessage {
		t.Fatalf("email entry: %v", err)
	}
	long := make([]string, 300)
	for i := range long {
		long[i] = "kmip-" + strings.Repeat("x", 3) + ".example.com"
	}
	if _, err := NormalizeHostnamesOrIPs(strings.Join(long, ",")); !errors.Is(err, ErrHostnamesOrIPsTooLong) {
		t.Fatalf("long list: %v", err)
	}
}

func TestKeyAlgorithm(t *testing.T) {
	for _, a := range []KeyAlgorithm{RSA2048, ECDSAP384, MLDSA65} {
		if !a.Valid() || a.IsComposite() {
			t.Errorf("%s should be a KMIP key algorithm", a)
		}
	}
	composite := KeyAlgorithm("MLDSA65-RSA3072-PSS-SHA512")
	if composite.Valid() || !composite.IsComposite() {
		t.Error("composite keys must be refused")
	}
	if KeyAlgorithm("nope").Valid() || KeyAlgorithm("nope").IsComposite() {
		t.Error("unknown algorithm")
	}
}

func TestTTL(t *testing.T) {
	for ttl, want := range map[string]bool{"1h": true, "12h": true, "30d": true, "1y": true, "1m": false, "59m": false, "abc": false, "": false, "3600000": true} {
		if got := TTLAtLeastFloor(ttl); got != want {
			t.Errorf("TTLAtLeastFloor(%q) = %v", ttl, got)
		}
	}
}

func TestSerialNumberCandidates(t *testing.T) {
	serial := "0a" + strings.Repeat("1", 38)
	if got := SerialNumberCandidates(strings.TrimLeft(strings.ToUpper(serial), "0")); len(got) != 1 || got[0] != serial {
		t.Fatalf("hex without leading zero: %v", got)
	}
	got := SerialNumberCandidates("255")
	if len(got) != 2 || got[0] != strings.Repeat("0", 37)+"255" || got[1] != strings.Repeat("0", 38)+"ff" {
		t.Fatalf("ambiguous digits: %v", got)
	}
	if got := SerialNumberCandidates("not-a-serial"); len(got) != 0 {
		t.Fatalf("garbage: %v", got)
	}
}

func TestHierarchyAndIssuance(t *testing.T) {
	orgID, clientID := uuid.New(), uuid.New()
	now := time.Now()
	h, err := NewHierarchy(orgID, ECDSAP256, now)
	if err != nil {
		t.Fatal(err)
	}
	root, _ := x509.ParseCertificate(h.Root.CertificateDER)
	clientCA, _ := x509.ParseCertificate(h.Client.CertificateDER)
	serverCA, _ := x509.ParseCertificate(h.Server.CertificateDER)
	if root.Subject.CommonName != "KMIP Root CA" || root.Subject.OrganizationalUnit[0] != orgID.String() || !root.IsCA || root.MaxPathLen != 1 {
		t.Fatalf("root: %+v", root.Subject)
	}
	if clientCA.CheckSignatureFrom(root) != nil || serverCA.CheckSignatureFrom(root) != nil || !clientCA.MaxPathLenZero {
		t.Fatal("intermediates must be signed by the root with path length 0")
	}
	if len(h.Root.SerialNumber) != SerialNumberLength || h.Client.ChainPEM != CertificatePEM(h.Root.CertificateDER) {
		t.Fatal("serial or chain")
	}

	issued, err := h.Client.IssueClientCertificate(clientID, "project-1", mustClassicalKey(t, ECDSAP256), now, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	leaf, _ := x509.ParseCertificate(issued.CertificateDER)
	if leaf.Subject.CommonName != clientID.String() || leaf.Subject.OrganizationalUnit[0] != "project-1" || leaf.CheckSignatureFrom(clientCA) != nil {
		t.Fatalf("client leaf: %+v", leaf.Subject)
	}
	if len(leaf.ExtKeyUsage) != 1 || leaf.ExtKeyUsage[0] != x509.ExtKeyUsageClientAuth || !strings.Contains(issued.PrivateKeyPEM, "BEGIN PRIVATE KEY") {
		t.Fatal("client leaf usage or key")
	}

	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	csrDER, _ := x509.CreateCertificateRequest(rand.Reader, &x509.CertificateRequest{Subject: pkix.Name{CommonName: "ignored", Organization: []string{"Acme"}}}, key)
	csr, err := ParseCSR(string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: csrDER})))
	if err != nil {
		t.Fatal(err)
	}
	signed, err := h.Client.SignClientCSR(clientID, "project-1", csr, mustNotVerify(t), now, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	fromCSR, _ := x509.ParseCertificate(signed.CertificateDER)
	if signed.KeyAlgorithm != ECDSAP256 || signed.PrivateKeyPEM != "" || fromCSR.Subject.CommonName != clientID.String() || fromCSR.Subject.Organization[0] != "Acme" {
		t.Fatalf("csr leaf: %+v", fromCSR.Subject)
	}

	server, err := h.Server.IssueServerCertificate("kmip-server", "localhost, 10.0.0.1", mustClassicalKey(t, RSA2048), now, 24*time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	serverLeaf, _ := x509.ParseCertificate(server.CertificateDER)
	if serverLeaf.DNSNames[0] != "localhost" || serverLeaf.IPAddresses[0].String() != "10.0.0.1" || serverLeaf.ExtKeyUsage[0] != x509.ExtKeyUsageServerAuth {
		t.Fatal("server leaf SANs or usage")
	}
	if pub, err := PublicKeyPEM(server.CertificateDER); err != nil || !strings.HasPrefix(pub, "-----BEGIN PUBLIC KEY-----") {
		t.Fatal("public key pem")
	}

	var unissuable *UnissuableAltNameError
	if _, err := h.Server.IssueServerCertificate("s", "admin@example.com", mustClassicalKey(t, RSA2048), now, time.Hour); !errors.As(err, &unissuable) {
		t.Fatalf("email SAN: %v", err)
	}
	if _, err := h.Server.IssueServerCertificate("s", "localhost", mustClassicalKey(t, RSA2048), now, 11*365*24*time.Hour); !errors.Is(err, ErrNotAfterAfterCA) {
		t.Fatalf("ttl past CA: %v", err)
	}
	if _, err := NewClassicalSubjectKey(MLDSA65); !errors.Is(err, ErrUnsupportedKeyAlgorithm) {
		t.Fatalf("classical ml-dsa: %v", err)
	}
	if _, err := NewPostQuantumSubjectKey(RSA2048, nil, nil); !errors.Is(err, ErrUnsupportedKeyAlgorithm) {
		t.Fatalf("post-quantum rsa: %v", err)
	}
}

func mustClassicalKey(t *testing.T, algorithm KeyAlgorithm) *SubjectKey {
	t.Helper()
	key, err := NewClassicalSubjectKey(algorithm)
	if err != nil {
		t.Fatal(err)
	}
	return key
}

// The CA signs with its classical key, so a post-quantum leaf needs no OpenSSL to issue or verify;
// the subject key bytes are opaque to the certificate.
func TestIssuePostQuantumLeaf(t *testing.T) {
	now := time.Now()
	h, err := NewHierarchy(uuid.New(), RSA2048, now)
	if err != nil {
		t.Fatal(err)
	}
	spki, err := asn1.Marshal(struct {
		Algorithm pkix.AlgorithmIdentifier
		PublicKey asn1.BitString
	}{pkix.AlgorithmIdentifier{Algorithm: asn1.ObjectIdentifier{2, 16, 840, 1, 101, 3, 4, 3, 17}}, asn1.BitString{Bytes: []byte{4, 5, 6}, BitLength: 24}})
	if err != nil {
		t.Fatal(err)
	}
	key, err := NewPostQuantumSubjectKey(MLDSA44, spki, []byte{7, 8, 9})
	if err != nil {
		t.Fatal(err)
	}
	clientID := uuid.New()
	issued, err := h.Client.IssueClientCertificate(clientID, "project-1", key, now, time.Hour)
	if err != nil {
		t.Fatal(err)
	}
	if issued.KeyAlgorithm != MLDSA44 || !strings.Contains(issued.PrivateKeyPEM, "BEGIN PRIVATE KEY") {
		t.Fatalf("issued %+v", issued)
	}

	leaf, err := x509.ParseCertificate(issued.CertificateDER)
	if err != nil {
		t.Fatal(err)
	}
	clientCA, _ := x509.ParseCertificate(h.Client.CertificateDER)
	if !bytes.Equal(leaf.RawSubjectPublicKeyInfo, spki) || leaf.Subject.CommonName != clientID.String() {
		t.Fatalf("leaf subject %+v", leaf.Subject)
	}
	if leaf.CheckSignatureFrom(clientCA) != nil {
		t.Fatal("leaf must verify against the client CA")
	}
	if len(leaf.ExtKeyUsage) != 1 || leaf.ExtKeyUsage[0] != x509.ExtKeyUsageClientAuth || !bytes.Equal(leaf.AuthorityKeyId, clientCA.SubjectKeyId) {
		t.Fatal("leaf extensions")
	}
	if _, err := h.Server.IssueServerCertificate("s", "localhost", key, now, 11*365*24*time.Hour); !errors.Is(err, ErrNotAfterAfterCA) {
		t.Fatalf("ttl past CA: %v", err)
	}
}
