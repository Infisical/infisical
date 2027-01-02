package pqc

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1" //nolint:gosec // RFC 5280 key identifiers are SHA-1 of the public key
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"math/big"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
	"time"
)

var (
	oidBasicConstraints       = asn1.ObjectIdentifier{2, 5, 29, 19}
	oidKeyUsage               = asn1.ObjectIdentifier{2, 5, 29, 15}
	oidSubjectKeyIdentifier   = asn1.ObjectIdentifier{2, 5, 29, 14}
	oidAuthorityKeyIdentifier = asn1.ObjectIdentifier{2, 5, 29, 35}
)

func mustMarshal(t *testing.T, value any, params string) []byte {
	t.Helper()
	der, err := asn1.MarshalWithParams(value, params)
	if err != nil {
		t.Fatal(err)
	}
	return der
}

func rawName(t *testing.T, commonName string) []byte {
	t.Helper()
	return mustMarshal(t, pkix.Name{CommonName: commonName}.ToRDNSequence(), "")
}

// caExtensions are BasicConstraints (CA, optional path length) and
// KeyUsage keyCertSign|cRLSign, both critical.
func caExtensions(t *testing.T, pathLen int) []pkix.Extension {
	type basicConstraints struct {
		IsCA    bool
		PathLen int `asn1:"optional,default:-1"`
	}
	return []pkix.Extension{
		{Id: oidBasicConstraints, Critical: true, Value: mustMarshal(t, basicConstraints{IsCA: true, PathLen: pathLen}, "")},
		{Id: oidKeyUsage, Critical: true, Value: mustMarshal(t, asn1.BitString{Bytes: []byte{0x06}, BitLength: 7}, "")},
	}
}

func keyIdentifier(t *testing.T, spki []byte) []byte {
	raw, err := RawKeyFromSPKI(spki)
	if err != nil {
		t.Fatal(err)
	}
	sum := sha1.Sum(raw) //nolint:gosec // see import
	return sum[:]
}

func subjectKeyIdentifier(t *testing.T, spki []byte) pkix.Extension {
	return pkix.Extension{Id: oidSubjectKeyIdentifier, Value: mustMarshal(t, keyIdentifier(t, spki), "")}
}

func authorityKeyIdentifier(t *testing.T, issuerSPKI []byte) pkix.Extension {
	type authorityKeyID struct {
		ID []byte `asn1:"tag:0"`
	}
	return pkix.Extension{Id: oidAuthorityKeyIdentifier, Value: mustMarshal(t, authorityKeyID{ID: keyIdentifier(t, issuerSPKI)}, "")}
}

func selfSigned(t *testing.T, private, public Key, commonName string, extensions []pkix.Extension) []byte {
	t.Helper()
	der, err := CreateCertificate(context.Background(), &CertificateTemplate{
		SerialNumber:  big.NewInt(1),
		RawIssuer:     rawName(t, commonName),
		RawSubject:    rawName(t, commonName),
		NotBefore:     time.Now(),
		NotAfter:      time.Now().Add(365 * 24 * time.Hour),
		PublicKeySPKI: public.DER,
		Extensions:    extensions,
	}, private)
	if err != nil {
		t.Fatalf("CreateCertificate: %v", err)
	}
	return der
}

func mustParse(t *testing.T, der []byte) *x509.Certificate {
	t.Helper()
	cert, err := x509.ParseCertificate(der)
	if err != nil {
		t.Fatalf("crypto/x509 rejects the certificate: %v", err)
	}
	return cert
}

func mustVerify(t *testing.T, certificateDER, spki []byte, want bool) {
	t.Helper()
	ok, err := VerifyCertificateSignature(context.Background(), certificateDER, spki)
	if err != nil || ok != want {
		t.Fatalf("VerifyCertificateSignature = %v, %v; want %v", ok, err, want)
	}
}

func pqcOpenSSLPaths() (bin, lib string) {
	bin, lib = os.Getenv("PQC_OPENSSL_BIN_PATH"), os.Getenv("PQC_OPENSSL_LIB_PATH")
	if bin == "" {
		bin = "/opt/openssl-pqc/bin/openssl"
	}
	if lib == "" {
		lib = "/opt/openssl-pqc/lib64:/opt/openssl-pqc/lib"
	}
	return bin, lib
}

// opensslVerifyChain checks the chain with the PQC OpenSSL binary, an
// implementation independent of this package. Composite algorithms are not
// in OpenSSL 3.5, so it only serves ML-DSA and SLH-DSA chains.
func opensslVerifyChain(t *testing.T, root, leaf []byte) {
	t.Helper()
	bin, lib := pqcOpenSSLPaths()
	dir := t.TempDir()
	rootPath, leafPath := filepath.Join(dir, "root.pem"), filepath.Join(dir, "leaf.pem")
	for path, der := range map[string][]byte{rootPath: root, leafPath: leaf} {
		if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der}), 0o600); err != nil {
			t.Fatal(err)
		}
	}
	cmd := exec.CommandContext(context.Background(), bin, "verify", "-CAfile", rootPath, leafPath) //nolint:gosec // test-only, operator-configured binary
	cmd.Env = []string{"LD_LIBRARY_PATH=" + lib}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("openssl verify: %v\n%s", err, out)
	}
}

func TestCreateCertificate_SelfSignedMLDSA87(t *testing.T) {
	requireBinary(t)
	private, public, err := GenerateKey(context.Background(), MLDSA87)
	if err != nil {
		t.Fatal(err)
	}
	der := selfSigned(t, private, public, "Test Root CA", append(caExtensions(t, -1), subjectKeyIdentifier(t, public.DER)))

	mustVerify(t, der, public.DER, true)

	cert := mustParse(t, der)
	if !bytes.Equal(cert.RawSubject, cert.RawIssuer) {
		t.Error("self-signed certificate has different subject and issuer")
	}
	if cert.Subject.CommonName != "Test Root CA" || cert.SerialNumber.Int64() != 1 || cert.Version != 3 {
		t.Errorf("subject %q serial %v version %d", cert.Subject, cert.SerialNumber, cert.Version)
	}
	if !cert.IsCA || !cert.BasicConstraintsValid || cert.MaxPathLen != -1 {
		t.Errorf("basic constraints: CA=%v pathLen=%d", cert.IsCA, cert.MaxPathLen)
	}
	if cert.KeyUsage != x509.KeyUsageCertSign|x509.KeyUsageCRLSign {
		t.Errorf("key usage %b", cert.KeyUsage)
	}
	if !bytes.Equal(cert.SubjectKeyId, keyIdentifier(t, public.DER)) {
		t.Error("subject key identifier mismatch")
	}
	if !bytes.Equal(cert.RawSubjectPublicKeyInfo, public.DER) {
		t.Error("certificate does not carry the ML-DSA public key")
	}
	opensslVerifyChain(t, der, der)

	_, other, err := GenerateKey(context.Background(), MLDSA87)
	if err != nil {
		t.Fatal(err)
	}
	mustVerify(t, der, other.DER, false)

	tampered := bytes.Clone(der)
	tampered[len(tampered)-1] ^= 1
	mustVerify(t, tampered, public.DER, false)
}

func TestCreateCertificate_IntermediateSignedByMLDSA87Root(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()
	rootPrivate, rootPublic, err := GenerateKey(ctx, MLDSA87)
	if err != nil {
		t.Fatal(err)
	}
	root := selfSigned(t, rootPrivate, rootPublic, "ML-DSA Root CA", append(caExtensions(t, -1), subjectKeyIdentifier(t, rootPublic.DER)))

	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	rsaSPKI, err := x509.MarshalPKIXPublicKey(&rsaKey.PublicKey)
	if err != nil {
		t.Fatal(err)
	}
	mldsa65Private, mldsa65Public, err := GenerateKey(ctx, MLDSA65)
	if err != nil {
		t.Fatal(err)
	}

	requesters := map[string]struct {
		spki   []byte
		signer Signer
	}{
		"RSA-2048": {rsaSPKI, ClassicalSigner{Key: rsaKey, Algorithm: x509.SHA256WithRSA}},
		MLDSA65:    {mldsa65Public.DER, mldsa65Private},
	}
	for subjectKey, requester := range requesters {
		t.Run(subjectKey, func(t *testing.T) {
			requestDER, err := CreateCertificateRequest(ctx, &CertificateRequestTemplate{
				RawSubject:    rawName(t, "ML-DSA Intermediate CA"),
				PublicKeySPKI: requester.spki,
				Extensions:    caExtensions(t, 0),
			}, requester.signer)
			if err != nil {
				t.Fatal(err)
			}
			if ok, err := VerifyCertificateRequestSignature(ctx, requestDER); err != nil || !ok {
				t.Fatalf("VerifyCertificateRequestSignature = %v, %v", ok, err)
			}
			request, err := ParseCertificateRequest(requestDER)
			if err != nil {
				t.Fatal(err)
			}
			spki := request.PublicKeySPKI

			intermediate, err := CreateCertificate(ctx, &CertificateTemplate{
				SerialNumber:  big.NewInt(2),
				RawIssuer:     mustParse(t, root).RawSubject,
				RawSubject:    request.RawSubject,
				NotBefore:     time.Now(),
				NotAfter:      time.Now().Add(5 * 365 * 24 * time.Hour),
				PublicKeySPKI: spki,
				Extensions: append(caExtensions(t, 0),
					authorityKeyIdentifier(t, rootPublic.DER), subjectKeyIdentifier(t, spki)),
			}, rootPrivate)
			if err != nil {
				t.Fatal(err)
			}

			cert := mustParse(t, intermediate)
			if cert.Issuer.CommonName != "ML-DSA Root CA" || cert.Subject.CommonName != "ML-DSA Intermediate CA" {
				t.Errorf("issuer %q subject %q", cert.Issuer, cert.Subject)
			}
			if !cert.IsCA || cert.MaxPathLen != 0 || !cert.MaxPathLenZero {
				t.Errorf("basic constraints: CA=%v pathLen=%d", cert.IsCA, cert.MaxPathLen)
			}
			if !bytes.Equal(cert.AuthorityKeyId, mustParse(t, root).SubjectKeyId) {
				t.Error("authority key identifier does not name the root")
			}
			if !bytes.Equal(cert.RawSubjectPublicKeyInfo, requester.spki) {
				t.Error("certificate does not carry the subject public key")
			}

			mustVerify(t, intermediate, mustParse(t, root).RawSubjectPublicKeyInfo, true)
			mustVerify(t, intermediate, spki, false)
			opensslVerifyChain(t, root, intermediate)

			chain, err := BuildChain(ctx, intermediate, [][]byte{root})
			if err != nil {
				t.Fatal(err)
			}
			if len(chain) != 2 || !bytes.Equal(chain[0], intermediate) || !bytes.Equal(chain[1], root) {
				t.Errorf("chain has %d certificates, want intermediate + root", len(chain))
			}
		})
	}
}

func TestCreateCertificate_Rejections(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()
	private, public, err := GenerateKey(ctx, MLDSA44)
	if err != nil {
		t.Fatal(err)
	}
	name := rawName(t, "Signer")
	valid := CertificateTemplate{
		SerialNumber: big.NewInt(1), RawIssuer: name, RawSubject: name,
		NotBefore: time.Now(), NotAfter: time.Now().Add(time.Hour), PublicKeySPKI: public.DER,
	}

	if _, err := CreateCertificate(ctx, &valid, public); err == nil {
		t.Error("signed a certificate with a public key")
	}
	unknown := private
	unknown.Algorithm = "ML-DSA-unknown"
	if _, err := CreateCertificate(ctx, &valid, unknown); err == nil || err.Error() != "Unknown PQC algorithm: ML-DSA-unknown" {
		t.Errorf("unknown algorithm: %v", err)
	}

	broken := map[string]func(*CertificateTemplate){
		"missing serial":      func(c *CertificateTemplate) { c.SerialNumber = nil },
		"negative serial":     func(c *CertificateTemplate) { c.SerialNumber = big.NewInt(-1) },
		"empty issuer":        func(c *CertificateTemplate) { c.RawIssuer = nil },
		"truncated subject":   func(c *CertificateTemplate) { c.RawSubject = name[:len(name)-1] },
		"trailing public key": func(c *CertificateTemplate) { c.PublicKeySPKI = append(bytes.Clone(public.DER), 0) },
	}
	for scenario, breakIt := range broken {
		template := valid
		breakIt(&template)
		if _, err := CreateCertificate(ctx, &template, private); err == nil {
			t.Errorf("%s: certificate created", scenario)
		}
	}
}

// relabel rewrites only the outer signatureAlgorithm, as an attacker
// presenting a signature under a different algorithm would.
func relabel(t *testing.T, certificateDER []byte, algorithmName string) []byte {
	t.Helper()
	var cert signedStructure
	if _, err := asn1.Unmarshal(certificateDER, &cert); err != nil {
		t.Fatal(err)
	}
	oid, err := parseOID(Combinations[algorithmName].OID)
	if err != nil {
		t.Fatal(err)
	}
	cert.SignatureAlgorithm = algorithmIdentifier{Algorithm: oid}
	return mustMarshal(t, cert, "")
}

func TestVerifyCertificateSignature_RSASignatureRelabelledAsComposite(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 3072)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1), Subject: pkix.Name{CommonName: "Signer"},
		NotBefore: time.Now(), NotAfter: time.Now().Add(24 * time.Hour),
		SignatureAlgorithm: x509.SHA256WithRSA,
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &key.PublicKey, key)
	if err != nil {
		t.Fatal(err)
	}
	cert := mustParse(t, der)
	if err := cert.CheckSignature(cert.SignatureAlgorithm, cert.RawTBSCertificate, cert.Signature); err != nil {
		t.Fatalf("RSA certificate does not verify before relabelling: %v", err)
	}
	mustVerify(t, der, cert.RawSubjectPublicKeyInfo, true)

	mustVerify(t, relabel(t, der, "MLDSA65-RSA3072-PSS-SHA512"), cert.RawSubjectPublicKeyInfo, false)
}

func TestVerifyCertificateSignature_CompositeRelabelledAsAnotherComposite(t *testing.T) {
	requireBinary(t)
	private, public, err := GenerateKey(context.Background(), "MLDSA87-ECDSA-P384-SHA512")
	if err != nil {
		t.Fatal(err)
	}
	der := selfSigned(t, private, public, "Signer", nil)
	mustVerify(t, der, public.DER, true)
	if len(mustParse(t, der).Extensions) != 0 {
		t.Error("certificate without extensions carries an extensions field")
	}

	mustVerify(t, relabel(t, der, "MLDSA65-RSA3072-PSS-SHA512"), public.DER, false)
}

func TestVerifyCertificateSignature_Malformed(t *testing.T) {
	requireBinary(t)
	private, public, err := GenerateKey(context.Background(), MLDSA44)
	if err != nil {
		t.Fatal(err)
	}
	der := selfSigned(t, private, public, "Signer", nil)

	for scenario, input := range map[string][]byte{
		"empty": nil, "truncated": der[:len(der)/2], "trailing bytes": append(bytes.Clone(der), 0), "not DER": []byte("certificate"),
	} {
		if ok, err := VerifyCertificateSignature(context.Background(), input, public.DER); err == nil || ok {
			t.Errorf("%s: %v, %v", scenario, ok, err)
		}
	}
	if ok, err := VerifyCertificateSignature(context.Background(), der, []byte("not a key")); err == nil || ok {
		t.Errorf("malformed public key: %v, %v", ok, err)
	}
}
