package pqc

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/ed25519"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/rsa"
	"crypto/x509"
	"encoding/pem"
	"os"
	"os/exec"
	"path/filepath"
	"testing"
)

func mustSPKI(t *testing.T, public any) []byte {
	t.Helper()
	der, err := x509.MarshalPKIXPublicKey(public)
	if err != nil {
		t.Fatal(err)
	}
	return der
}

func mustRequest(t *testing.T, template *CertificateRequestTemplate, signer Signer) []byte {
	t.Helper()
	der, err := CreateCertificateRequest(context.Background(), template, signer)
	if err != nil {
		t.Fatalf("CreateCertificateRequest: %v", err)
	}
	return der
}

func mustVerifyRequest(t *testing.T, requestDER []byte, want bool) {
	t.Helper()
	ok, err := VerifyCertificateRequestSignature(context.Background(), requestDER)
	if err != nil || ok != want {
		t.Fatalf("VerifyCertificateRequestSignature = %v, %v; want %v", ok, err, want)
	}
}

// opensslVerifyRequest checks the request with the PQC OpenSSL binary
// (ML-DSA, SLH-DSA and classical keys; it has no composite algorithms).
func opensslVerifyRequest(t *testing.T, requestDER []byte) {
	t.Helper()
	bin, lib := pqcOpenSSLPaths()
	path := filepath.Join(t.TempDir(), "request.pem")
	if err := os.WriteFile(path, pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE REQUEST", Bytes: requestDER}), 0o600); err != nil {
		t.Fatal(err)
	}
	cmd := exec.CommandContext(context.Background(), bin, "req", "-config", os.DevNull, "-in", path, "-verify", "-noout") //nolint:gosec // test-only, operator-configured binary
	cmd.Env = []string{"LD_LIBRARY_PATH=" + lib}
	if out, err := cmd.CombinedOutput(); err != nil {
		t.Fatalf("openssl req -verify: %v\n%s", err, out)
	}
}

func TestCreateCertificateRequest_Classical(t *testing.T) {
	rsaKey, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	ecKey, err := ecdsa.GenerateKey(elliptic.P384(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	edPublic, edPrivate, err := ed25519.GenerateKey(rand.Reader)
	if err != nil {
		t.Fatal(err)
	}

	signers := map[string]struct {
		public any
		signer ClassicalSigner
	}{
		"RSA PKCS#1 SHA-256": {&rsaKey.PublicKey, ClassicalSigner{Key: rsaKey, Algorithm: x509.SHA256WithRSA}},
		"RSA PKCS#1 SHA-512": {&rsaKey.PublicKey, ClassicalSigner{Key: rsaKey, Algorithm: x509.SHA512WithRSA}},
		"RSA-PSS SHA-256":    {&rsaKey.PublicKey, ClassicalSigner{Key: rsaKey, Algorithm: x509.SHA256WithRSAPSS}},
		"RSA-PSS SHA-384":    {&rsaKey.PublicKey, ClassicalSigner{Key: rsaKey, Algorithm: x509.SHA384WithRSAPSS}},
		"ECDSA SHA-384":      {&ecKey.PublicKey, ClassicalSigner{Key: ecKey, Algorithm: x509.ECDSAWithSHA384}},
		"Ed25519":            {edPublic, ClassicalSigner{Key: edPrivate, Algorithm: x509.PureEd25519}},
	}
	for name, tc := range signers {
		t.Run(name, func(t *testing.T) {
			spki := mustSPKI(t, tc.public)
			requestDER := mustRequest(t, &CertificateRequestTemplate{
				RawSubject: rawName(t, "Classical Requester"), PublicKeySPKI: spki, Extensions: caExtensions(t, 0),
			}, tc.signer)
			mustVerifyRequest(t, requestDER, true)

			// crypto/x509 is an independent reader of the same bytes.
			parsed, err := x509.ParseCertificateRequest(requestDER)
			if err != nil {
				t.Fatalf("crypto/x509 rejects the request: %v", err)
			}
			if err := parsed.CheckSignature(); err != nil {
				t.Errorf("crypto/x509 rejects the signature: %v", err)
			}
			if parsed.SignatureAlgorithm != tc.signer.Algorithm {
				t.Errorf("signature algorithm %v, want %v", parsed.SignatureAlgorithm, tc.signer.Algorithm)
			}
			if parsed.Subject.CommonName != "Classical Requester" || len(parsed.Extensions) != 2 {
				t.Errorf("subject %q, %d extensions", parsed.Subject, len(parsed.Extensions))
			}
			if !bytes.Equal(parsed.RawSubjectPublicKeyInfo, spki) {
				t.Error("request does not carry the public key")
			}
		})
	}
}

func TestCreateCertificateRequest_PQC(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()
	for _, algorithm := range []string{MLDSA65, "SLH-DSA-SHA2-128f", "MLDSA87-ECDSA-P384-SHA512"} {
		t.Run(algorithm, func(t *testing.T) {
			private, public, err := GenerateKey(ctx, algorithm)
			if err != nil {
				t.Fatal(err)
			}
			extensions := caExtensions(t, 0)
			requestDER := mustRequest(t, &CertificateRequestTemplate{
				RawSubject: rawName(t, "PQC Intermediate CA"), PublicKeySPKI: public.DER, Extensions: extensions,
			}, private)
			mustVerifyRequest(t, requestDER, true)
			if !IsComposite(algorithm) {
				opensslVerifyRequest(t, requestDER)
			}

			request, err := ParseCertificateRequest(requestDER)
			if err != nil {
				t.Fatal(err)
			}
			if !bytes.Equal(request.RawSubject, rawName(t, "PQC Intermediate CA")) || !bytes.Equal(request.PublicKeySPKI, public.DER) {
				t.Error("parsed request does not carry the subject and public key")
			}
			if len(request.Extensions) != len(extensions) {
				t.Fatalf("%d extensions, want %d", len(request.Extensions), len(extensions))
			}
			for i, extension := range extensions {
				got := request.Extensions[i]
				if !got.Id.Equal(extension.Id) || got.Critical != extension.Critical || !bytes.Equal(got.Value, extension.Value) {
					t.Errorf("extension %d differs", i)
				}
			}
			parsed, err := x509.ParseCertificateRequest(requestDER)
			if err != nil {
				t.Fatalf("crypto/x509 rejects the request: %v", err)
			}
			if parsed.Subject.CommonName != "PQC Intermediate CA" || len(parsed.Extensions) != 2 {
				t.Errorf("subject %q, %d extensions", parsed.Subject, len(parsed.Extensions))
			}

			tampered := bytes.Clone(requestDER)
			tampered[len(tampered)-1] ^= 1
			mustVerifyRequest(t, tampered, false)

			// A request for someone else's key is not proof of possession.
			_, otherPublic, err := GenerateKey(ctx, algorithm)
			if err != nil {
				t.Fatal(err)
			}
			stolen := mustRequest(t, &CertificateRequestTemplate{
				RawSubject: rawName(t, "PQC Intermediate CA"), PublicKeySPKI: otherPublic.DER,
			}, private)
			mustVerifyRequest(t, stolen, false)
		})
	}
}

func TestCreateCertificateRequest_WithoutExtensions(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	requestDER := mustRequest(t, &CertificateRequestTemplate{
		RawSubject: rawName(t, "Plain"), PublicKeySPKI: mustSPKI(t, &key.PublicKey),
	}, ClassicalSigner{Key: key, Algorithm: x509.ECDSAWithSHA256})
	mustVerifyRequest(t, requestDER, true)

	request, err := ParseCertificateRequest(requestDER)
	if err != nil || len(request.Extensions) != 0 {
		t.Fatalf("ParseCertificateRequest = %v extensions, %v", request, err)
	}
	if parsed, err := x509.ParseCertificateRequest(requestDER); err != nil || parsed.CheckSignature() != nil {
		t.Errorf("crypto/x509 rejects the request: %v", err)
	}
}

func TestCreateCertificateRequest_Rejections(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	ctx := context.Background()
	spki := mustSPKI(t, &key.PublicKey)
	name := rawName(t, "Requester")
	signer := ClassicalSigner{Key: key, Algorithm: x509.ECDSAWithSHA256}

	templates := map[string]CertificateRequestTemplate{
		"empty subject":       {PublicKeySPKI: spki},
		"truncated subject":   {RawSubject: name[:len(name)-1], PublicKeySPKI: spki},
		"trailing public key": {RawSubject: name, PublicKeySPKI: append(bytes.Clone(spki), 0)},
	}
	for scenario, template := range templates {
		if _, err := CreateCertificateRequest(ctx, &template, signer); err == nil {
			t.Errorf("%s: request created", scenario)
		}
	}

	valid := CertificateRequestTemplate{RawSubject: name, PublicKeySPKI: spki}
	signers := map[string]Signer{
		"no private key":        ClassicalSigner{Algorithm: x509.ECDSAWithSHA256},
		"unsupported algorithm": ClassicalSigner{Key: key, Algorithm: x509.ECDSAWithSHA1},
		"PQC public key":        Key{Algorithm: MLDSA44},
		"unknown PQC algorithm": Key{Algorithm: "ML-DSA-unknown", Private: true},
	}
	for scenario, bad := range signers {
		if _, err := CreateCertificateRequest(ctx, &valid, bad); err == nil {
			t.Errorf("%s: request created", scenario)
		}
	}

	requestDER := mustRequest(t, &valid, signer)
	for scenario, input := range map[string][]byte{
		"empty": nil, "truncated": requestDER[:len(requestDER)/2], "trailing bytes": append(bytes.Clone(requestDER), 0), "not DER": []byte("request"),
	} {
		if ok, err := VerifyCertificateRequestSignature(ctx, input); err == nil || ok {
			t.Errorf("verify %s: %v, %v", scenario, ok, err)
		}
		if _, err := ParseCertificateRequest(input); err == nil {
			t.Errorf("parse %s: accepted", scenario)
		}
	}
}

func TestVerifyCertificateRequestSignature_RelabelledAlgorithm(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()
	private, public, err := GenerateKey(ctx, "MLDSA87-ECDSA-P384-SHA512")
	if err != nil {
		t.Fatal(err)
	}
	requestDER := mustRequest(t, &CertificateRequestTemplate{RawSubject: rawName(t, "Signer"), PublicKeySPKI: public.DER}, private)
	mustVerifyRequest(t, requestDER, true)
	mustVerifyRequest(t, relabel(t, requestDER, "MLDSA65-RSA3072-PSS-SHA512"), false)
}
