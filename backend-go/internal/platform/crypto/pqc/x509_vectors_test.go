package pqc

import (
	"bytes"
	"context"
	"crypto/x509"
	"encoding/base64"
	"encoding/json"
	"os"
	"testing"
)

type x509Vectors struct {
	Chains []struct {
		RootAlgorithm string `json:"rootAlgorithm"`
		Root          string `json:"root"`
		Issued        []struct {
			Requester       string `json:"requester"`
			Request         string `json:"request"`
			RequestVerifies bool   `json:"requestVerifies"`
			Certificate     string `json:"certificate"`
			ChainLength     int    `json:"chainLength"`
		} `json:"issued"`
	} `json:"chains"`
}

func mustDecodeBase64(t *testing.T, encoded string) []byte {
	t.Helper()
	decoded, err := base64.StdEncoding.DecodeString(encoded)
	if err != nil {
		t.Fatalf("decoding vector: %v", err)
	}
	return decoded
}

func subjectPublicKey(t *testing.T, certificateDER []byte) []byte {
	t.Helper()
	certificate, err := x509.ParseCertificate(certificateDER)
	if err != nil {
		t.Fatalf("parsing certificate: %v", err)
	}
	return certificate.RawSubjectPublicKeyInfo
}

// The vectors are requests and certificates the TypeScript backend built with
// @peculiar/x509 (see testdata/gen_x509_vectors.ts), together with what its
// request.verify() and X509ChainBuilder reported for them.
func TestTypeScriptX509Vectors(t *testing.T) {
	requireBinary(t)
	raw, err := os.ReadFile("testdata/x509-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var vectors x509Vectors
	if err := json.Unmarshal(raw, &vectors); err != nil {
		t.Fatal(err)
	}
	if len(vectors.Chains) == 0 {
		t.Fatal("no vectors")
	}
	ctx := context.Background()

	for _, chain := range vectors.Chains {
		root := mustDecodeBase64(t, chain.Root)
		rootKey := subjectPublicKey(t, root)
		for _, issued := range chain.Issued {
			t.Run(chain.RootAlgorithm+" issues "+issued.Requester, func(t *testing.T) {
				requestDER := mustDecodeBase64(t, issued.Request)
				certificateDER := mustDecodeBase64(t, issued.Certificate)

				verified, err := VerifyCertificateRequestSignature(ctx, requestDER)
				if err != nil {
					t.Fatalf("VerifyCertificateRequestSignature: %v", err)
				}
				if verified != issued.RequestVerifies {
					t.Errorf("request verified = %v, TypeScript reported %v", verified, issued.RequestVerifies)
				}

				request, err := ParseCertificateRequest(requestDER)
				if err != nil {
					t.Fatalf("ParseCertificateRequest: %v", err)
				}
				if !bytes.Equal(request.PublicKeySPKI, subjectPublicKey(t, certificateDER)) {
					t.Error("request public key is not the one TypeScript put in the certificate")
				}
				if len(request.Extensions) != 2 {
					t.Errorf("request carries %d extensions, want 2", len(request.Extensions))
				}

				signed, err := VerifyCertificateSignature(ctx, certificateDER, rootKey)
				if err != nil {
					t.Fatalf("VerifyCertificateSignature: %v", err)
				}
				if !signed {
					t.Error("certificate does not verify against the root key")
				}
				if selfSigned, err := VerifyCertificateSignature(ctx, certificateDER, request.PublicKeySPKI); err == nil && selfSigned {
					t.Error("certificate verifies against its own key")
				}

				built, err := BuildChain(ctx, certificateDER, [][]byte{root})
				if err != nil {
					t.Fatalf("BuildChain: %v", err)
				}
				if len(built) != issued.ChainLength {
					t.Fatalf("chain has %d certificates, TypeScript built %d", len(built), issued.ChainLength)
				}
				if !bytes.Equal(built[0], certificateDER) || !bytes.Equal(built[1], root) {
					t.Error("chain is not [certificate, root]")
				}
			})
		}
	}
}
