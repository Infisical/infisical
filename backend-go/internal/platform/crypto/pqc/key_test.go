package pqc

import (
	"bytes"
	"context"
	"encoding/asn1"
	"testing"
)

func TestKey_MLDSA(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()
	// OpenSSL 3.5 writes an ML-DSA private key as SEQUENCE { seed, expanded key },
	// so the raw private key is the expanded key (2560/4032/4896 bytes) plus a
	// 32-byte seed and 10 bytes of DER framing. The TS backend run against the
	// same binary yields these sizes.
	sizes := map[string]struct{ private, public int }{
		MLDSA44: {2602, 1312},
		MLDSA65: {4074, 1952},
		MLDSA87: {4938, 2592},
	}

	for algorithm, size := range sizes {
		t.Run(algorithm, func(t *testing.T) {
			private, public, err := GenerateKey(ctx, algorithm)
			if err != nil {
				t.Fatal(err)
			}
			if !private.Private || public.Private || private.Algorithm != algorithm || public.Algorithm != algorithm {
				t.Fatalf("generated keys: %+v / %+v", private.Algorithm, public.Algorithm)
			}
			if len(private.Raw) != size.private || len(public.Raw) != size.public {
				t.Errorf("raw key sizes %d/%d, want %d/%d", len(private.Raw), len(public.Raw), size.private, size.public)
			}

			message := []byte("Hello, post-quantum world!")
			signature, err := private.Sign(ctx, message)
			if err != nil || len(signature) == 0 {
				t.Fatalf("Sign: %v", err)
			}
			if ok, err := public.Verify(ctx, algorithm, signature, message); err != nil || !ok {
				t.Errorf("Verify = %v, %v", ok, err)
			}
			if ok, err := public.Verify(ctx, algorithm, signature, []byte("Tampered message")); err != nil || ok {
				t.Errorf("tampered message: %v, %v", ok, err)
			}
			if ok, err := public.Verify(ctx, "SLH-DSA-SHA2-128s", signature, message); err != nil || ok {
				t.Errorf("signature claiming another algorithm: %v, %v", ok, err)
			}
			if _, err := public.Sign(ctx, message); err == nil {
				t.Error("signed with a public key")
			}

			// The fallback algorithm is deliberately wrong: the OID decides.
			importedPrivate, err := ImportPrivateKey(private.DER, "ML-DSA-unknown")
			if err != nil || importedPrivate.Algorithm != algorithm || !importedPrivate.Private {
				t.Fatalf("ImportPrivateKey: %+v, %v", importedPrivate.Algorithm, err)
			}
			signature, err = importedPrivate.Sign(ctx, []byte("Roundtrip test"))
			if err != nil {
				t.Fatal(err)
			}
			importedPublic, err := ImportPublicKey(public.DER, "ML-DSA-unknown")
			if err != nil || importedPublic.Algorithm != algorithm || importedPublic.Private {
				t.Fatalf("ImportPublicKey: %+v, %v", importedPublic.Algorithm, err)
			}
			if ok, err := importedPublic.Verify(ctx, algorithm, signature, []byte("Roundtrip test")); err != nil || !ok {
				t.Errorf("round trip through DER: %v, %v", ok, err)
			}

			derived, err := PublicKeyFromSecret(ctx, algorithm, private.Raw)
			if err != nil || !bytes.Equal(derived.Raw, public.Raw) || !bytes.Equal(derived.DER, public.DER) {
				t.Errorf("PublicKeyFromSecret differs from the generated public key: %v", err)
			}
		})
	}
}

func TestKey_Composite(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()
	const algorithm = "MLDSA44-Ed25519-SHA512"

	private, public, err := GenerateKey(ctx, algorithm)
	if err != nil {
		t.Fatal(err)
	}
	if name, ok := AlgorithmFromDER(private.DER); !ok || name != algorithm {
		t.Errorf("private DER algorithm = %q, %v", name, ok)
	}
	if name, ok := AlgorithmFromDER(public.DER); !ok || name != algorithm {
		t.Errorf("public DER algorithm = %q, %v", name, ok)
	}
	imported, err := ImportPrivateKey(private.DER, "")
	if err != nil || imported.Algorithm != algorithm || !bytes.Equal(imported.Raw, private.Raw) {
		t.Fatalf("ImportPrivateKey: %v", err)
	}
	signature, err := imported.Sign(ctx, []byte("composite"))
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := public.Verify(ctx, algorithm, signature, []byte("composite")); err != nil || !ok {
		t.Errorf("Verify = %v, %v", ok, err)
	}
	if ok, _ := public.Verify(ctx, algorithm, signature, []byte("other")); ok {
		t.Error("verified another message")
	}
	derived, err := PublicKeyFromSecret(ctx, algorithm, private.Raw)
	if err != nil || !bytes.Equal(derived.DER, public.DER) {
		t.Errorf("PublicKeyFromSecret differs: %v", err)
	}
}

func TestKey_UnknownAlgorithm(t *testing.T) {
	if _, err := NewKey("RSA_2048", []byte{1}, true); err == nil || err.Error() != "Unknown PQC OID for RSA_2048" {
		t.Errorf("NewKey: %v", err)
	}
	_, err := PublicKeyFromSecret(context.Background(), "RSA_2048", []byte{1})
	if err == nil || err.Error() != "Unknown PQC algorithm: RSA_2048" {
		t.Errorf("PublicKeyFromSecret: %v", err)
	}
}

func TestImport_AlgorithmDetection(t *testing.T) {
	const unregisteredOID = "1.2.3.4"

	// No PQC OID: the size of an ML-DSA key identifies it.
	public, err := ImportPublicKey(mustEncode(t, EncodeSPKI, unregisteredOID, make([]byte, 1952)), "fallback")
	if err != nil || public.Algorithm != MLDSA65 {
		t.Errorf("public key by size: %q, %v", public.Algorithm, err)
	}
	private, err := ImportPrivateKey(mustEncode(t, EncodePKCS8, unregisteredOID, make([]byte, 4896)), "fallback")
	if err != nil || private.Algorithm != MLDSA87 {
		t.Errorf("private key by size: %q, %v", private.Algorithm, err)
	}
	// Neither OID nor size: the caller's algorithm stands.
	private, err = ImportPrivateKey(mustEncode(t, EncodePKCS8, unregisteredOID, []byte{1, 2, 3}), "fallback")
	if err != nil || private.Algorithm != "fallback" || !bytes.Equal(private.Raw, []byte{1, 2, 3}) {
		t.Errorf("fallback: %q, %v", private.Algorithm, err)
	}
	// The OID wins over a size that says otherwise.
	slh, _ := NameToOID("SLH-DSA-SHA2-128s")
	public, err = ImportPublicKey(mustEncode(t, EncodeSPKI, slh, make([]byte, 1312)), "fallback")
	if err != nil || public.Algorithm != "SLH-DSA-SHA2-128s" {
		t.Errorf("OID over size: %q, %v", public.Algorithm, err)
	}

	if _, err := ImportPrivateKey([]byte("garbage"), "x"); err == nil {
		t.Error("garbage private key accepted")
	}
	if _, err := ImportPublicKey([]byte("garbage"), "x"); err == nil {
		t.Error("garbage public key accepted")
	}
	if _, ok := AlgorithmFromDER([]byte("garbage")); ok {
		t.Error("garbage has an algorithm")
	}
}

func TestImportPrivateKey_UnwrapsLegacyDoubleOctetString(t *testing.T) {
	oid, _ := NameToOID(MLDSA44)
	raw := bytes.Repeat([]byte{0xaa}, 2560)
	wrapped, err := asn1.Marshal(raw)
	if err != nil {
		t.Fatal(err)
	}
	key, err := ImportPrivateKey(mustEncode(t, EncodePKCS8, oid, wrapped), "")
	if err != nil || !bytes.Equal(key.Raw, raw) {
		t.Errorf("double wrapped key not unwrapped: %d bytes, %v", len(key.Raw), err)
	}

	// A raw key that merely starts with 0x04 is left alone.
	startsWithOctetTag := append([]byte{0x04, 0xff}, bytes.Repeat([]byte{1}, 30)...)
	key, err = ImportPrivateKey(mustEncode(t, EncodePKCS8, oid, startsWithOctetTag), "")
	if err != nil || !bytes.Equal(key.Raw, startsWithOctetTag) {
		t.Errorf("raw key starting with 0x04 was altered: %x, %v", key.Raw, err)
	}
}
