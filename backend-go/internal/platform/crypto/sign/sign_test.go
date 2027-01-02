package sign

import (
	"bytes"
	"context"
	"crypto/ed25519"
	"crypto/sha256"
	"crypto/sha512"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"slices"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
	"github.com/infisical/api/internal/platform/crypto/pqcopenssl"
	"github.com/infisical/api/internal/platform/errutil"
)

var payload = []byte("payload to sign")

func assertBadRequest(t *testing.T, name string, err error, message string) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != 400 {
		t.Errorf("%s: err = %v, want a 400", name, err)
		return
	}
	if message != "" && appErr.Message != message {
		t.Errorf("%s: message = %q, want %q", name, appErr.Message, message)
	}
}

func generate(t *testing.T, svc *Service) (privateKey, publicKey []byte) {
	t.Helper()
	ctx := context.Background()
	privateKey, err := svc.GeneratePrivateKey(ctx)
	if err != nil {
		t.Fatal(err)
	}
	publicKey, err = svc.PublicKey(ctx, privateKey)
	if err != nil {
		t.Fatal(err)
	}
	return privateKey, publicKey
}

func TestEd25519(t *testing.T) {
	ctx := context.Background()
	svc := New(Ed25519)
	privateKey, publicKey := generate(t, svc)

	block, _ := pem.Decode(privateKey)
	if block == nil || block.Type != "PRIVATE KEY" {
		t.Fatal("private key is not PKCS#8 PEM")
	}
	parsed, err := x509.ParsePKCS8PrivateKey(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	edKey, ok := parsed.(ed25519.PrivateKey)
	if !ok {
		t.Fatalf("private key is %T", parsed)
	}
	if len(publicKey) != 44 {
		t.Errorf("SPKI public key is %d bytes, want 44", len(publicKey))
	}

	signature, err := svc.Sign(ctx, payload, privateKey, SignEd25519, false)
	if err != nil {
		t.Fatal(err)
	}
	again, _ := svc.Sign(ctx, payload, privateKey, SignEd25519, false)
	if len(signature) != 64 || !bytes.Equal(signature, again) {
		t.Error("signature must be 64 bytes and deterministic")
	}
	if ok, err := svc.Verify(ctx, payload, signature, publicKey, SignEd25519, false); err != nil || !ok {
		t.Errorf("valid signature: %v, %v", ok, err)
	}

	tampered := bytes.Clone(signature)
	tampered[0] ^= 1
	_, otherPublicKey := generate(t, svc)
	rejections := []struct {
		name      string
		data, sig []byte
		publicKey []byte
	}{
		{"tampered message", []byte("other payload"), signature, publicKey},
		{"tampered signature", payload, tampered, publicKey},
		{"another key", payload, signature, otherPublicKey},
		{"malformed public key", payload, signature, []byte("not a key")},
	}
	for _, rejection := range rejections {
		if ok, err := svc.Verify(ctx, rejection.data, rejection.sig, rejection.publicKey, SignEd25519, false); err != nil || ok {
			t.Errorf("%s: %v, %v", rejection.name, ok, err)
		}
	}

	digest := sha256.Sum256(payload)
	_, err = svc.Sign(ctx, digest[:], privateKey, SignEd25519, true)
	assertBadRequest(t, "sign digest", err, "ED25519 does not support digested input")
	_, err = svc.Verify(ctx, digest[:], make([]byte, 64), publicKey, SignEd25519, true)
	assertBadRequest(t, "verify digest", err, "ED25519 does not support digested input")

	_, err = svc.Sign(ctx, payload, privateKey, ECDSASHA256, false)
	assertBadRequest(t, "sign with ECDSA", err, "KMS ED25519 key cannot be used with ECDSA_SHA_256 signing algorithm")
	_, err = svc.Verify(ctx, payload, make([]byte, 64), publicKey, RSAPSSSHA256, false)
	assertBadRequest(t, "verify with RSA-PSS", err, "KMS ED25519 key cannot be used with RSASSA_PSS_SHA_256 signing algorithm")

	external := ed25519.Sign(edKey, payload)
	if ok, _ := svc.Verify(ctx, payload, external, publicKey, SignEd25519, false); !ok {
		t.Error("signature made outside the service did not verify")
	}
}

func TestOtherKeyTypesCannotSignWithEd25519(t *testing.T) {
	for _, algorithm := range []KeyAlgorithm{RSA2048, ECCP256} {
		svc := New(algorithm)
		privateKey, _ := generate(t, svc)
		_, err := svc.Sign(context.Background(), payload, privateKey, SignEd25519, false)
		assertBadRequest(t, string(algorithm), err, "KMS "+string(algorithm)+" key cannot be used with ED25519 signing algorithm")
	}
	// The scheme check runs before the key is read, so RSA-4096 needs no slow key generation.
	_, err := New(RSA4096).Sign(context.Background(), payload, nil, SignEd25519, false)
	assertBadRequest(t, "RSA_4096", err, "KMS RSA_4096 key cannot be used with ED25519 signing algorithm")
}

func TestSigningAlgorithmsFor(t *testing.T) {
	rsaSchemes := []SigningAlgorithm{RSAPSSSHA512, RSAPSSSHA384, RSAPSSSHA256, RSAPKCS1SHA512, RSAPKCS1SHA384, RSAPKCS1SHA256}
	ecdsaSchemes := []SigningAlgorithm{ECDSASHA512, ECDSASHA384, ECDSASHA256}
	cases := map[KeyAlgorithm][]SigningAlgorithm{
		Ed25519: {SignEd25519},
		MLDSA65: {SignMLDSA65},
		RSA2048: rsaSchemes,
		RSA4096: rsaSchemes,
		ECCP384: ecdsaSchemes,
		"DSA":   nil,
	}
	for algorithm, want := range cases {
		if got := SigningAlgorithmsFor(algorithm); !slices.Equal(got, want) {
			t.Errorf("%s: %v", algorithm, got)
		}
	}
}

func TestRSA2048(t *testing.T) {
	ctx := context.Background()
	svc := New(RSA2048)
	privateKey, publicKey := generate(t, svc)
	digest := sha256.Sum256(payload)

	signature, err := svc.Sign(ctx, digest[:], privateKey, RSAPKCS1SHA256, true)
	if err != nil {
		t.Fatal(err)
	}
	if len(signature) != 256 {
		t.Errorf("signature is %d bytes", len(signature))
	}
	if ok, _ := svc.Verify(ctx, payload, signature, publicKey, RSAPKCS1SHA256, false); !ok {
		t.Error("digest signature does not verify against the message")
	}
	if ok, _ := svc.Verify(ctx, digest[:], signature, publicKey, RSAPKCS1SHA256, true); !ok {
		t.Error("digest signature does not verify against the digest")
	}

	_, err = svc.Sign(ctx, digest[:], privateKey, RSAPSSSHA256, true)
	assertBadRequest(t, "PSS digest sign", err, "RSA PSS does not support digested input")
	_, err = svc.Verify(ctx, digest[:], signature, publicKey, RSAPSSSHA256, true)
	assertBadRequest(t, "PSS digest verify", err, "RSA PSS does not support digested input")

	_, err = svc.Sign(ctx, digest[:], privateKey, RSAPKCS1SHA512, true)
	assertBadRequest(t, "SHA-256 digest for a SHA-512 scheme", err,
		"Failed to sign RSA digest with RSASSA_PKCS1_V1_5_SHA_512 due to signing error. Ensure that your digest is hashed with SHA512.")

	for _, scheme := range SigningAlgorithmsFor(RSA2048) {
		signature, err := svc.Sign(ctx, payload, privateKey, scheme, false)
		if err != nil {
			t.Fatalf("%s: %v", scheme, err)
		}
		if ok, _ := svc.Verify(ctx, payload, signature, publicKey, scheme, false); !ok {
			t.Errorf("%s: round trip failed", scheme)
		}
		if ok, _ := svc.Verify(ctx, []byte("other"), signature, publicKey, scheme, false); ok {
			t.Errorf("%s: verified another message", scheme)
		}
		for _, other := range SigningAlgorithmsFor(RSA2048) {
			if other == scheme {
				continue
			}
			if ok, _ := svc.Verify(ctx, payload, signature, publicKey, other, false); ok {
				t.Errorf("%s signature verified as %s", scheme, other)
			}
		}
	}
}

func TestECDSA(t *testing.T) {
	ctx := context.Background()
	for _, algorithm := range []KeyAlgorithm{ECCP256, ECCP384, ECCP521} {
		svc := New(algorithm)
		privateKey, publicKey := generate(t, svc)
		for _, scheme := range SigningAlgorithmsFor(algorithm) {
			signature, err := svc.Sign(ctx, payload, privateKey, scheme, false)
			if err != nil {
				t.Fatalf("%s/%s: %v", algorithm, scheme, err)
			}
			if ok, _ := svc.Verify(ctx, payload, signature, publicKey, scheme, false); !ok {
				t.Errorf("%s/%s: round trip failed", algorithm, scheme)
			}
			if ok, _ := svc.Verify(ctx, []byte("other"), signature, publicKey, scheme, false); ok {
				t.Errorf("%s/%s: verified another message", algorithm, scheme)
			}
		}

		digest := sha512.Sum384(payload)
		signature, err := svc.Sign(ctx, digest[:], privateKey, ECDSASHA384, true)
		if err != nil {
			t.Fatal(err)
		}
		if ok, _ := svc.Verify(ctx, payload, signature, publicKey, ECDSASHA384, false); !ok {
			t.Errorf("%s: digest signature does not verify against the message", algorithm)
		}
		_, err = svc.Sign(ctx, digest[:], privateKey, ECDSASHA256, true)
		assertBadRequest(t, "wrong digest size", err,
			"Failed to sign ECC digest with ECDSA_SHA_256 due to signing error. Ensure that your digest is hashed with SHA256.")

		_, err = svc.Sign(ctx, payload, privateKey, RSAPKCS1SHA256, false)
		assertBadRequest(t, "ECC key with RSA scheme", err, "")
	}
}

func TestMLDSA(t *testing.T) {
	ctx := context.Background()
	if availability := pqcopenssl.Check(ctx); !availability.Available {
		t.Skipf("PQC OpenSSL unavailable: %s", availability.Reason)
	}
	for _, algorithm := range []KeyAlgorithm{MLDSA44, MLDSA65, MLDSA87} {
		svc := New(algorithm)
		scheme := SigningAlgorithm(algorithm)
		privateKey, publicKey := generate(t, svc)
		if _, rest := pem.Decode(privateKey); len(rest) != len(privateKey) {
			t.Errorf("%s: private key must be DER, not PEM", algorithm)
		}

		signature, err := svc.Sign(ctx, payload, privateKey, scheme, false)
		if err != nil {
			t.Fatal(err)
		}
		if ok, err := svc.Verify(ctx, payload, signature, publicKey, scheme, false); err != nil || !ok {
			t.Errorf("%s: round trip: %v, %v", algorithm, ok, err)
		}
		if ok, err := svc.Verify(ctx, []byte("other"), signature, publicKey, scheme, false); err != nil || ok {
			t.Errorf("%s: other message: %v, %v", algorithm, ok, err)
		}
		if _, err := svc.Verify(ctx, payload, signature, []byte("not a key"), scheme, false); err == nil {
			t.Errorf("%s: a key the binary cannot load must be an error", algorithm)
		}

		_, err = svc.Sign(ctx, payload, privateKey, scheme, true)
		assertBadRequest(t, "sign digest", err, "ML-DSA does not support digested input")
		_, err = svc.Verify(ctx, payload, signature, publicKey, scheme, true)
		assertBadRequest(t, "verify digest", err, "ML-DSA does not support digested input")
		_, err = svc.Sign(ctx, payload, privateKey, SignEd25519, false)
		assertBadRequest(t, "other scheme", err, "")
	}
}

// Signatures and JWKs produced by the TypeScript backend.
func TestCrossLanguage(t *testing.T) {
	var fixture struct {
		Sign []struct {
			KeyAlgorithm     KeyAlgorithm     `json:"keyAlgorithm"`
			SigningAlgorithm SigningAlgorithm `json:"signingAlgorithm"`
			PrivateKey       string           `json:"privateKey"`
			PublicKey        string           `json:"publicKey"`
			Data             string           `json:"data"`
			Signature        string           `json:"signature"`
			IsDigest         bool             `json:"isDigest"`
			JWK              json.RawMessage  `json:"jwk"`
		} `json:"sign"`
	}
	vectors.Load(t, "sign", &fixture.Sign)
	if len(fixture.Sign) == 0 {
		t.Fatal("no signing vectors")
	}
	ctx := context.Background()

	for _, vector := range fixture.Sign {
		name := string(vector.KeyAlgorithm) + "/" + string(vector.SigningAlgorithm)
		if IsPQC(vector.KeyAlgorithm) && !pqcopenssl.Check(ctx).Available {
			continue
		}
		svc := New(vector.KeyAlgorithm)
		privateKey, publicKey := vectors.B64(t, vector.PrivateKey), vectors.B64(t, vector.PublicKey)
		data, signature := vectors.B64(t, vector.Data), vectors.B64(t, vector.Signature)

		if ok, err := svc.Verify(ctx, data, signature, publicKey, vector.SigningAlgorithm, vector.IsDigest); err != nil || !ok {
			t.Errorf("%s: TS signature rejected: %v", name, err)
		}
		derived, err := svc.PublicKey(ctx, privateKey)
		if err != nil || !bytes.Equal(derived, publicKey) {
			t.Errorf("%s: public key differs from TS: %v", name, err)
		}
		ours, err := svc.Sign(ctx, data, privateKey, vector.SigningAlgorithm, vector.IsDigest)
		if err != nil {
			t.Errorf("%s: signing with the TS key: %v", name, err)
		} else if ok, _ := svc.Verify(ctx, data, ours, publicKey, vector.SigningAlgorithm, vector.IsDigest); !ok {
			t.Errorf("%s: own signature rejected", name)
		}

		if !HasJWK(vector.KeyAlgorithm) {
			if len(vector.JWK) != 0 && string(vector.JWK) != "null" {
				t.Errorf("%s: unexpected JWK in fixture", name)
			}
			continue
		}
		jwk, err := NewPublicJWK(publicKey, vector.KeyAlgorithm, "key-1")
		if err != nil {
			t.Fatalf("%s: %v", name, err)
		}
		got, _ := json.Marshal(jwk)
		var want bytes.Buffer
		if err := json.Compact(&want, vector.JWK); err != nil {
			t.Fatal(err)
		}
		if string(got) != want.String() {
			t.Errorf("%s: JWK\n got %s\nwant %s", name, got, want.String())
		}
	}
}

func TestJWK(t *testing.T) {
	for algorithm, want := range map[KeyAlgorithm]bool{
		RSA2048: true, RSA4096: true, ECCP256: true, ECCP384: true, ECCP521: true, Ed25519: true,
		MLDSA44: false, MLDSA65: false, MLDSA87: false,
	} {
		if HasJWK(algorithm) != want {
			t.Errorf("HasJWK(%s) = %v", algorithm, !want)
		}
	}

	_, err := PublicJWKParams([]byte("not a key"))
	assertBadRequest(t, "malformed key", err, "Keys of type 'unknown' can't be represented as a JWK. Use an RSA, ECC or ED25519 key.")

	_, publicKey := generate(t, New(ECCP521))
	params, err := PublicJWKParams(publicKey)
	if err != nil {
		t.Fatal(err)
	}
	// 66 bytes per P-521 coordinate, zero padded, is 88 base64url characters.
	if params.KeyType != "EC" || params.Curve != "P-521" || len(params.X) != 88 || len(params.Y) != 88 || params.Use != "" || params.KeyID != "" {
		t.Errorf("params = %+v", params)
	}
}
