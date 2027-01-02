package pqc

import (
	"bytes"
	"context"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/rand"
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"testing"
	"time"
)

type testAuthority struct {
	name   string
	spki   []byte
	signer Signer
}

func pqcAuthority(t *testing.T, name, algorithm string) testAuthority {
	t.Helper()
	private, public, err := GenerateKey(context.Background(), algorithm)
	if err != nil {
		t.Fatal(err)
	}
	return testAuthority{name: name, spki: public.DER, signer: private}
}

func ecdsaAuthority(t *testing.T, name string) testAuthority {
	t.Helper()
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	return testAuthority{name: name, spki: mustSPKI(t, &key.PublicKey), signer: ClassicalSigner{Key: key, Algorithm: x509.ECDSAWithSHA256}}
}

// issue signs subject's certificate with issuer's key; extensions name the
// issuer's key unless given.
func issue(t *testing.T, issuer, subject testAuthority, extensions ...pkix.Extension) []byte {
	t.Helper()
	if extensions == nil {
		extensions = append(caExtensions(t, -1), authorityKeyIdentifier(t, issuer.spki), subjectKeyIdentifier(t, subject.spki))
	}
	der, err := CreateCertificate(context.Background(), &CertificateTemplate{
		SerialNumber:  big.NewInt(time.Now().UnixNano()),
		RawIssuer:     rawName(t, issuer.name),
		RawSubject:    rawName(t, subject.name),
		NotBefore:     time.Now().Add(-time.Minute),
		NotAfter:      time.Now().Add(time.Hour),
		PublicKeySPKI: subject.spki,
		Extensions:    extensions,
	}, issuer.signer)
	if err != nil {
		t.Fatalf("CreateCertificate: %v", err)
	}
	return der
}

func mustChain(t *testing.T, certificateDER []byte, candidates [][]byte, want ...[]byte) {
	t.Helper()
	chain, err := BuildChain(context.Background(), certificateDER, candidates)
	if err != nil {
		t.Fatalf("BuildChain: %v", err)
	}
	if len(chain) != len(want) {
		t.Fatalf("chain has %d certificates, want %d", len(chain), len(want))
	}
	for i := range want {
		if !bytes.Equal(chain[i], want[i]) {
			t.Errorf("chain[%d] is not the expected certificate", i)
		}
	}
}

func TestBuildChain_MixedAlgorithms(t *testing.T) {
	requireBinary(t)
	root := pqcAuthority(t, "PQC Root CA", MLDSA87)
	intermediate := ecdsaAuthority(t, "Classical Intermediate CA")
	leaf := pqcAuthority(t, "PQC Leaf", MLDSA44)

	rootCert := issue(t, root, root)
	intermediateCert := issue(t, root, intermediate)
	leafCert := issue(t, intermediate, leaf)
	mustVerify(t, leafCert, intermediate.spki, true)
	mustVerify(t, leafCert, root.spki, false)
	mustVerify(t, leafCert, leaf.spki, false)

	mustChain(t, leafCert, [][]byte{rootCert, intermediateCert}, leafCert, intermediateCert, rootCert)
	mustChain(t, leafCert, [][]byte{intermediateCert}, leafCert, intermediateCert)
	mustChain(t, leafCert, [][]byte{rootCert}, leafCert)
	mustChain(t, leafCert, nil, leafCert)
	mustChain(t, rootCert, [][]byte{rootCert, intermediateCert}, rootCert)
}

func TestBuildChain_SkipsCandidatesThatDidNotSign(t *testing.T) {
	requireBinary(t)
	root := pqcAuthority(t, "Root CA", MLDSA65)
	impostor := pqcAuthority(t, "Root CA", MLDSA65)
	classicalImpostor := ecdsaAuthority(t, "Root CA")
	leaf := ecdsaAuthority(t, "Leaf")

	rootCert := issue(t, root, root)
	impostorCert := issue(t, impostor, impostor)
	classicalImpostorCert := issue(t, classicalImpostor, classicalImpostor)
	// No key identifiers: the name matches every candidate, so only the signature tells them apart.
	leafCert := issue(t, root, leaf, caExtensions(t, 0)...)

	mustChain(t, leafCert, [][]byte{impostorCert, classicalImpostorCert, rootCert}, leafCert, rootCert)
	mustChain(t, leafCert, [][]byte{impostorCert, classicalImpostorCert}, leafCert)

	// An authority key identifier naming another key rules the real issuer out.
	mislabelled := issue(t, root, leaf, authorityKeyIdentifier(t, impostor.spki))
	mustChain(t, mislabelled, [][]byte{rootCert}, mislabelled)
}

func TestBuildChain_Classical(t *testing.T) {
	root := ecdsaAuthority(t, "Classical Root CA")
	leaf := ecdsaAuthority(t, "Classical Leaf")
	rootCert := issue(t, root, root)
	leafCert := issue(t, root, leaf)

	mustChain(t, leafCert, [][]byte{rootCert}, leafCert, rootCert)

	// crypto/x509 builds the same path from the same bytes.
	roots := x509.NewCertPool()
	roots.AddCert(mustParse(t, rootCert))
	if _, err := mustParse(t, leafCert).Verify(x509.VerifyOptions{Roots: roots, KeyUsages: []x509.ExtKeyUsage{x509.ExtKeyUsageAny}}); err != nil {
		t.Errorf("crypto/x509 does not verify the chain: %v", err)
	}
}

func TestBuildChain_CircularDependency(t *testing.T) {
	a := ecdsaAuthority(t, "CA A")
	b := ecdsaAuthority(t, "CA B")
	aSignedByB := issue(t, b, a)
	bSignedByA := issue(t, a, b)

	_, err := BuildChain(context.Background(), aSignedByB, [][]byte{aSignedByB, bSignedByA})
	if err == nil || err.Error() != "Cannot build a certificate chain. Circular dependency." {
		t.Errorf("BuildChain = %v", err)
	}
}

func TestBuildChain_Malformed(t *testing.T) {
	root := ecdsaAuthority(t, "Root CA")
	leaf := ecdsaAuthority(t, "Leaf")
	rootCert := issue(t, root, root)
	leafCert := issue(t, root, leaf)

	if _, err := BuildChain(context.Background(), []byte("certificate"), [][]byte{rootCert}); err == nil {
		t.Error("malformed certificate accepted")
	}
	if _, err := BuildChain(context.Background(), leafCert, [][]byte{[]byte("candidate"), rootCert}); err == nil {
		t.Error("malformed candidate accepted")
	}
}
