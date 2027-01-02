package kem

import (
	"bytes"
	"context"
	"crypto/aes"
	"crypto/cipher"
	"crypto/hkdf"
	"crypto/sha256"
	"errors"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/pqcopenssl"
	"github.com/infisical/api/internal/platform/errutil"
)

func requireBinary(t *testing.T) {
	t.Helper()
	if availability := pqcopenssl.Check(context.Background()); !availability.Available {
		t.Skipf("PQC OpenSSL unavailable: %s", availability.Reason)
	}
}

func encodeTLV(tag byte, value []byte) []byte {
	n := len(value)
	var header []byte
	switch {
	case n < 128:
		header = []byte{tag, byte(n)}
	case n < 256:
		header = []byte{tag, 0x81, byte(n)}
	default:
		header = []byte{tag, 0x82, byte(n / 256), byte(n % 256)}
	}
	return append(header, value...)
}

func concat(parts ...[]byte) []byte {
	return bytes.Join(parts, nil)
}

func assertInvalidKey(t *testing.T, name string, err error) {
	t.Helper()
	var invalid *PrivateKeyInvalidError
	if !errors.As(err, &invalid) {
		t.Errorf("%s: err = %v, want PrivateKeyInvalidError", name, err)
	}
}

func assertBadRequest(t *testing.T, name string, err error) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != 400 {
		t.Errorf("%s: err = %v, want a 400", name, err)
	}
}

func TestIsAlgorithm(t *testing.T) {
	for algorithm, want := range map[string]bool{
		"ML_KEM_512": true, "ML_KEM_768": true, "ML_KEM_1024": true, "ML_DSA_44": false, "aes-256-gcm": false,
	} {
		if got := IsAlgorithm(algorithm); got != want {
			t.Errorf("IsAlgorithm(%q) = %v", algorithm, got)
		}
	}
	if _, err := New("ML_DSA_44"); err == nil {
		t.Error("New accepted a signature algorithm")
	}
}

func TestValidatePrivateKey_RejectsNonDER(t *testing.T) {
	svc, _ := New(MLKEM768)
	err := svc.ValidatePrivateKey(context.Background(), []byte("not-der"))
	assertInvalidKey(t, "not DER", err)
	if err.Error() != privateKeyInvalidMessage {
		t.Errorf("message = %q", err.Error())
	}
}

var parameterSets = []struct {
	algorithm        Algorithm
	wrapAlgorithmID  byte
	ciphertextBytes  int
	expandedKeyBytes int
}{
	{MLKEM512, 1, 768, 1632},
	{MLKEM768, 2, 1088, 2400},
	{MLKEM1024, 3, 1568, 3168},
}

// splitInnerKey returns the seed and expanded key of OpenSSL's default
// "both" private key form.
func splitInnerKey(t *testing.T, privateKey []byte, expandedKeyBytes int) (seed, expanded []byte) {
	t.Helper()
	parsed, ok := parsePKCS8(privateKey)
	if !ok {
		t.Fatal("generated key does not parse")
	}
	both, ok := readCanonicalTLV(parsed.innerKey, 0)
	if !ok || both.tag != 0x30 {
		t.Fatal("generated key is not in seed+expanded form")
	}
	seedTLV, ok := readCanonicalTLV(both.value, 0)
	if !ok || len(seedTLV.value) != 64 {
		t.Fatal("unexpected seed")
	}
	expandedTLV, ok := readCanonicalTLV(both.value, seedTLV.end)
	if !ok || len(expandedTLV.value) != expandedKeyBytes {
		t.Fatal("unexpected expanded key")
	}
	return seedTLV.value, expandedTLV.value
}

func TestValidatePrivateKey_StrictPKCS8AndKeyForms(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()

	for _, tc := range parameterSets {
		t.Run(string(tc.algorithm), func(t *testing.T) {
			svc, _ := New(tc.algorithm)
			privateKey, err := svc.GeneratePrivateKey(ctx)
			if err != nil {
				t.Fatal(err)
			}
			otherPrivateKey, _ := svc.GeneratePrivateKey(ctx)
			publicKey, err := svc.PublicKey(ctx, privateKey)
			if err != nil {
				t.Fatal(err)
			}
			otherPublicKey, _ := svc.PublicKey(ctx, otherPrivateKey)

			if err := svc.ValidatePrivateKey(ctx, privateKey); err != nil {
				t.Fatalf("generated key rejected: %v", err)
			}
			assertInvalidKey(t, "trailing byte", svc.ValidatePrivateKey(ctx, append(bytes.Clone(privateKey), 0x00)))

			versionIdx := bytes.Index(privateKey, []byte{0x02, 0x01, 0x00})
			if versionIdx <= 0 {
				t.Fatal("version not found")
			}
			bodyAfterVersion := privateKey[versionIdx+3:]
			algorithmID, _ := readCanonicalTLV(bodyAfterVersion, 0)
			algorithmIDBytes := bodyAfterVersion[:algorithmID.end]
			wrapInner := func(inner []byte) []byte {
				return encodeTLV(0x30, concat([]byte{0x02, 0x01, 0x00}, algorithmIDBytes, encodeTLV(0x04, inner)))
			}

			seedA, expandedA := splitInnerKey(t, privateKey, tc.expandedKeyBytes)
			_, expandedB := splitInnerKey(t, otherPrivateKey, tc.expandedKeyBytes)

			variants := map[string][]byte{
				"seed only":     wrapInner(encodeTLV(0x80, seedA)),
				"expanded only": wrapInner(encodeTLV(0x04, expandedA)),
				"both":          wrapInner(encodeTLV(0x30, concat(encodeTLV(0x04, seedA), encodeTLV(0x04, expandedA)))),
			}
			for name, variant := range variants {
				if err := svc.ValidatePrivateKey(ctx, variant); err != nil {
					t.Errorf("%s: rejected: %v", name, err)
					continue
				}
				derived, err := svc.PublicKey(ctx, variant)
				if err != nil || !bytes.Equal(derived, publicKey) {
					t.Errorf("%s: derived a different public key: %v", name, err)
				}
				sealed, err := svc.Encapsulate(ctx, derived)
				if err != nil {
					t.Fatal(err)
				}
				secret, err := svc.Decapsulate(ctx, variant, sealed.Ciphertext)
				if err != nil || !bytes.Equal(secret, sealed.SharedSecret) {
					t.Errorf("%s: decapsulation mismatch: %v", name, err)
				}
			}

			mismatched := wrapInner(encodeTLV(0x30, concat(encodeTLV(0x04, seedA), encodeTLV(0x04, expandedB))))
			assertInvalidKey(t, "seed and expanded key of different keys", svc.ValidatePrivateKey(ctx, mismatched))

			flipped := bytes.Clone(expandedA)
			flipped[len(flipped)-1]++
			flippedKey := wrapInner(encodeTLV(0x30, concat(encodeTLV(0x04, seedA), encodeTLV(0x04, flipped))))
			assertInvalidKey(t, "flipped expanded key", svc.ValidatePrivateKey(ctx, flippedKey))

			v1WithoutPublicKey := bytes.Clone(privateKey)
			v1WithoutPublicKey[versionIdx+2] = 0x01
			assertInvalidKey(t, "v1 without public key", svc.ValidatePrivateKey(ctx, v1WithoutPublicKey))

			rawPublic, _ := rawPublicKeyFromSPKI(publicKey)
			otherRawPublic, _ := rawPublicKeyFromSPKI(otherPublicKey)
			buildV1 := func(embedded []byte) []byte {
				return encodeTLV(0x30, concat([]byte{0x02, 0x01, 0x01}, bodyAfterVersion, encodeTLV(0x81, concat([]byte{0x00}, embedded))))
			}
			if err := svc.ValidatePrivateKey(ctx, buildV1(rawPublic)); err != nil {
				t.Errorf("v1 with matching public key rejected: %v", err)
			}
			err = svc.ValidatePrivateKey(ctx, buildV1(otherRawPublic))
			assertInvalidKey(t, "v1 with another key's public key", err)
			if err != nil && err.Error() != "Invalid private key material. The embedded ML-KEM public key does not match the private key." {
				t.Errorf("message = %q", err.Error())
			}

			allOnes := wrapInner(encodeTLV(0x04, bytes.Repeat([]byte{0xff}, tc.expandedKeyBytes)))
			assertInvalidKey(t, "expanded key OpenSSL refuses", svc.ValidatePrivateKey(ctx, allOnes))

			highTagAttribute := encodeTLV(0xa0, encodeTLV(0x30, concat(
				[]byte{0x06, 0x03, 0x55, 0x04, 0x03},
				encodeTLV(0x31, []byte{0x9f, 0x1f, 0x01, 0x00}),
			)))
			withAttribute := encodeTLV(0x30, concat([]byte{0x02, 0x01, 0x00}, bodyAfterVersion, highTagAttribute))
			if err := svc.ValidatePrivateKey(ctx, withAttribute); err != nil {
				t.Errorf("attributes with a high tag number rejected: %v", err)
			}

			deeplyNested := []byte{0x05, 0x00}
			for range 20 {
				deeplyNested = encodeTLV(0x30, deeplyNested)
			}
			withDeepAttributes := encodeTLV(0x30, concat([]byte{0x02, 0x01, 0x00}, bodyAfterVersion, encodeTLV(0xa0, deeplyNested)))
			assertInvalidKey(t, "attributes nested 20 deep", svc.ValidatePrivateKey(ctx, withDeepAttributes))

			berBody := concat(privateKey[4:versionIdx], []byte{0x02, 0x81, 0x01, 0x00}, privateKey[versionIdx+3:])
			nonCanonical := concat([]byte{0x30, 0x82, byte(len(berBody) / 256), byte(len(berBody) % 256)}, berBody)
			assertInvalidKey(t, "long-form length that fits the short form", svc.ValidatePrivateKey(ctx, nonCanonical))

			for _, other := range parameterSets {
				if other.algorithm == tc.algorithm {
					continue
				}
				otherSvc, _ := New(other.algorithm)
				assertInvalidKey(t, "key of another parameter set", otherSvc.ValidatePrivateKey(ctx, privateKey))
			}
		})
	}
}

func TestDecapsulate_WrongLengthAndImplicitRejection(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()

	for _, tc := range parameterSets {
		t.Run(string(tc.algorithm), func(t *testing.T) {
			svc, _ := New(tc.algorithm)
			privateKey, _ := svc.GeneratePrivateKey(ctx)
			publicKey, _ := svc.PublicKey(ctx, privateKey)
			sealed, err := svc.Encapsulate(ctx, publicKey)
			if err != nil {
				t.Fatal(err)
			}
			if len(sealed.Ciphertext) != tc.ciphertextBytes || len(sealed.SharedSecret) != 32 {
				t.Fatalf("ciphertext %d bytes, secret %d bytes", len(sealed.Ciphertext), len(sealed.SharedSecret))
			}
			recovered, err := svc.Decapsulate(ctx, privateKey, sealed.Ciphertext)
			if err != nil || !bytes.Equal(recovered, sealed.SharedSecret) {
				t.Fatalf("round trip: %v", err)
			}

			_, err = svc.Decapsulate(ctx, privateKey, make([]byte, 16))
			assertBadRequest(t, "16-byte ciphertext", err)

			tampered := bytes.Clone(sealed.Ciphertext)
			tampered[0]++
			rejected, err := svc.Decapsulate(ctx, privateKey, tampered)
			if err != nil || len(rejected) != 32 || bytes.Equal(rejected, sealed.SharedSecret) {
				t.Errorf("tampered ciphertext must yield a different 32-byte secret: %v", err)
			}
		})
	}
}

func TestWrapKey_WireFormatAndRejections(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()

	for _, tc := range parameterSets {
		t.Run(string(tc.algorithm), func(t *testing.T) {
			svc, _ := New(tc.algorithm)
			privateKey, _ := svc.GeneratePrivateKey(ctx)
			publicKey, _ := svc.PublicKey(ctx, privateKey)
			otherPrivateKey, _ := svc.GeneratePrivateKey(ctx)

			dataKey := bytes.Repeat([]byte{0x42}, 32)
			wrapped, err := svc.WrapKey(ctx, publicKey, dataKey)
			if err != nil {
				t.Fatal(err)
			}

			ciphertextEnd := 2 + tc.ciphertextBytes
			ivEnd := ciphertextEnd + 12
			tagEnd := ivEnd + 16
			if wrapped[0] != 0x01 || wrapped[1] != tc.wrapAlgorithmID || len(wrapped) != tagEnd+len(dataKey) {
				t.Fatalf("header %x, length %d", wrapped[:2], len(wrapped))
			}

			// Open the envelope without the package's own code to pin the format.
			kemCiphertext := wrapped[2:ciphertextEnd]
			sharedSecret, err := svc.Decapsulate(ctx, privateKey, kemCiphertext)
			if err != nil {
				t.Fatal(err)
			}
			kek, _ := hkdf.Key(sha256.New, sharedSecret, kemCiphertext, "infisical-kms-ml-kem-wrap-v1:"+string(tc.algorithm), 32)
			block, _ := aes.NewCipher(kek)
			aead, _ := cipher.NewGCM(block)
			sealed := concat(wrapped[tagEnd:], wrapped[ivEnd:tagEnd])
			independent, err := aead.Open(nil, wrapped[ciphertextEnd:ivEnd], sealed, wrapped[:ciphertextEnd])
			if err != nil || !bytes.Equal(independent, dataKey) {
				t.Fatalf("independent unwrap failed: %v", err)
			}

			unwrapped, err := svc.UnwrapKey(ctx, privateKey, wrapped)
			if err != nil || !bytes.Equal(unwrapped, dataKey) {
				t.Fatalf("unwrap: %v", err)
			}

			tamper := func(index int, value func(byte) byte) []byte {
				out := bytes.Clone(wrapped)
				out[index] = value(out[index])
				return out
			}
			increment := func(b byte) byte { return b + 1 }
			oversized := bytes.Repeat([]byte{0x01}, tagEnd+MaxWrapPlaintextBytes+1)
			oversized[1] = tc.wrapAlgorithmID

			rejections := []struct {
				name string
				key  []byte
				blob []byte
			}{
				{"tampered KEM ciphertext", privateKey, tamper(5, increment)},
				{"tampered tag", privateKey, tamper(ivEnd, increment)},
				{"tampered payload", privateKey, tamper(len(wrapped)-1, increment)},
				{"unknown version", privateKey, tamper(0, func(byte) byte { return 0x02 })},
				{"other algorithm id", privateKey, tamper(1, func(b byte) byte { return b%3 + 1 })},
				{"oversized", privateKey, oversized},
				{"another key", otherPrivateKey, wrapped},
				{"too short", privateKey, make([]byte, 10)},
			}
			for _, rejection := range rejections {
				if _, err := svc.UnwrapKey(ctx, rejection.key, rejection.blob); !errors.Is(err, ErrWrappedKeyInvalid) {
					t.Errorf("%s: err = %v, want ErrWrappedKeyInvalid", rejection.name, err)
				}
			}

			_, err = svc.WrapKey(ctx, publicKey, nil)
			assertBadRequest(t, "empty plaintext", err)
			_, err = svc.WrapKey(ctx, publicKey, make([]byte, MaxWrapPlaintextBytes+1))
			assertBadRequest(t, "oversized plaintext", err)
		})
	}
}

func TestParsePKCS8_RejectsWithoutOpenSSL(t *testing.T) {
	oid768 := []byte{0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x04, 0x02}
	seedKey := encodeTLV(0x04, encodeTLV(0x80, make([]byte, 64)))
	valid := encodeTLV(0x30, concat([]byte{0x02, 0x01, 0x00}, encodeTLV(0x30, oid768), seedKey))
	if parsed, ok := parsePKCS8(valid); !ok || parsed.algorithm != MLKEM768 || !isValidInnerKey(parsed.innerKey, 2400) {
		t.Fatal("well-formed seed key rejected")
	}

	mldsaOID := []byte{0x06, 0x09, 0x60, 0x86, 0x48, 0x01, 0x65, 0x03, 0x04, 0x03, 0x11}
	cases := map[string][]byte{
		"empty":               {},
		"not a sequence":      encodeTLV(0x31, valid[2:]),
		"version 2":           encodeTLV(0x30, concat([]byte{0x02, 0x01, 0x02}, encodeTLV(0x30, oid768), seedKey)),
		"non-KEM algorithm":   encodeTLV(0x30, concat([]byte{0x02, 0x01, 0x00}, encodeTLV(0x30, mldsaOID), seedKey)),
		"algorithm with NULL": encodeTLV(0x30, concat([]byte{0x02, 0x01, 0x00}, encodeTLV(0x30, concat(oid768, []byte{0x05, 0x00})), seedKey)),
		"trailing field":      encodeTLV(0x30, concat([]byte{0x02, 0x01, 0x00}, encodeTLV(0x30, oid768), seedKey, []byte{0x05, 0x00})),
		"indefinite length":   {0x30, 0x80, 0x00, 0x00},
	}
	for name, der := range cases {
		if _, ok := parsePKCS8(der); ok {
			t.Errorf("%s: accepted", name)
		}
	}

	shortSeed := encodeTLV(0x80, make([]byte, 63))
	if isValidInnerKey(shortSeed, 2400) {
		t.Error("63-byte seed accepted")
	}
}
