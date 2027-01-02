package pqc

import (
	"bytes"
	"context"
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"crypto/x509"
	"encoding/asn1"
	"encoding/base64"
	"encoding/hex"
	"encoding/json"
	"os"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/pqcopenssl"
)

type rfcVector struct {
	combination Combination
	publicKey   []byte
	privateKey  []byte
	signature   []byte
}

// loadRFCVectors reads the test vectors published with the composite
// signatures specification.
func loadRFCVectors(t *testing.T) (message []byte, vectors map[string]rfcVector) {
	t.Helper()
	raw, err := os.ReadFile("testdata/rfc10073-vectors.json")
	if err != nil {
		t.Fatal(err)
	}
	var file struct {
		M     string `json:"m"`
		Tests []struct {
			TcID string `json:"tcId"`
			PK   string `json:"pk"`
			SK   string `json:"sk"`
			S    string `json:"s"`
		} `json:"tests"`
	}
	if err := json.Unmarshal(raw, &file); err != nil {
		t.Fatal(err)
	}
	decode := func(s string) []byte {
		out, err := base64.StdEncoding.DecodeString(s)
		if err != nil {
			t.Fatal(err)
		}
		return out
	}
	vectors = map[string]rfcVector{}
	for _, test := range file.Tests {
		name := strings.TrimPrefix(test.TcID, "id-")
		c, ok := Combinations[name]
		if !ok {
			t.Fatalf("vector %s has no combination", test.TcID)
		}
		vectors[name] = rfcVector{combination: c, publicKey: decode(test.PK), privateKey: decode(test.SK), signature: decode(test.S)}
	}
	if len(vectors) != len(Combinations) {
		t.Fatalf("%d vectors for %d combinations", len(vectors), len(Combinations))
	}
	return decode(file.M), vectors
}

func requireBinary(t *testing.T) {
	t.Helper()
	if availability := pqcopenssl.Check(context.Background()); !availability.Available {
		t.Skipf("PQC OpenSSL unavailable: %s", availability.Reason)
	}
}

func mustEncode(t *testing.T, encode func(string, []byte) ([]byte, error), oid string, raw []byte) []byte {
	t.Helper()
	der, err := encode(oid, raw)
	if err != nil {
		t.Fatal(err)
	}
	return der
}

func assertErrorContains(t *testing.T, name string, err error, want string) {
	t.Helper()
	if err == nil || !strings.Contains(err.Error(), want) {
		t.Errorf("%s: err = %v, want it to contain %q", name, err, want)
	}
}

func TestComposite_RFCVectors(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()
	message, vectors := loadRFCVectors(t)

	for name, vector := range vectors {
		t.Run(name, func(t *testing.T) {
			c := vector.combination
			if ok, err := c.Verify(ctx, vector.publicKey, message, vector.signature); err != nil || !ok {
				t.Fatalf("RFC signature rejected: %v", err)
			}
			derived, err := c.DerivePublicKey(ctx, vector.privateKey)
			if err != nil || !bytes.Equal(derived, vector.publicKey) {
				t.Fatalf("derived public key differs from the RFC's: %v", err)
			}

			signWith := func(privateKey []byte) []byte {
				signer, err := c.NewSoftwareSigner(privateKey)
				if err != nil {
					t.Fatal(err)
				}
				signature, err := c.Sign(ctx, message, signer)
				if err != nil {
					t.Fatal(err)
				}
				return signature
			}
			if ok, _ := c.Verify(ctx, vector.publicKey, message, signWith(vector.privateKey)); !ok {
				t.Error("signature made with the RFC key rejected")
			}
			generated, err := c.GenerateKeyPair(ctx)
			if err != nil {
				t.Fatal(err)
			}
			signature := signWith(generated.RawPrivateKey)
			if ok, _ := c.Verify(ctx, generated.RawPublicKey, message, signature); !ok {
				t.Error("signature made with a generated key rejected")
			}
			if ok, _ := c.Verify(ctx, vector.publicKey, message, signature); ok {
				t.Error("signature verified under another key")
			}
			if ok, _ := c.Verify(ctx, generated.RawPublicKey, []byte("other"), signature); ok {
				t.Error("signature verified for another message")
			}
		})
	}
}

func TestCompositeVerify_RejectsEitherHalfWrong(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()
	message, vectors := loadRFCVectors(t)
	vector := vectors["MLDSA44-ECDSA-P256-SHA256"]

	for _, index := range []int{0, len(vector.signature) - 1} {
		tampered := bytes.Clone(vector.signature)
		tampered[index] ^= 1
		if ok, err := vector.combination.Verify(ctx, vector.publicKey, message, tampered); err != nil || ok {
			t.Errorf("bit flipped at %d: %v, %v", index, ok, err)
		}
	}
	if ok, _ := vector.combination.Verify(ctx, vector.publicKey[:100], message, vector.signature); ok {
		t.Error("truncated public key accepted")
	}
	if ok, _ := vector.combination.Verify(ctx, vector.publicKey, message, vector.signature[:100]); ok {
		t.Error("truncated signature accepted")
	}
}

type stubSigner struct {
	mldsa     func(ctx context.Context, m []byte, contextString string) ([]byte, error)
	classical func(ctx context.Context, m []byte) ([]byte, error)
}

func (s stubSigner) SignMLDSA(ctx context.Context, m []byte, contextString string) ([]byte, error) {
	return s.mldsa(ctx, m, contextString)
}

func (s stubSigner) SignClassical(ctx context.Context, m []byte) ([]byte, error) {
	return s.classical(ctx, m)
}

func TestCompositeVerify_RejectsRSA2048Half(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()
	message, vectors := loadRFCVectors(t)
	vector := vectors["MLDSA65-RSA3072-PSS-SHA512"]
	c := vector.combination

	rsa2048, _ := rsa.GenerateKey(rand.Reader, 2048)
	software, err := c.NewSoftwareSigner(vector.privateKey)
	if err != nil {
		t.Fatal(err)
	}
	signature, err := c.Sign(ctx, message, stubSigner{
		mldsa: software.SignMLDSA,
		classical: func(_ context.Context, m []byte) ([]byte, error) {
			sum := sha256.Sum256(m)
			return rsa.SignPSS(rand.Reader, rsa2048, crypto.SHA256, sum[:], &rsa.PSSOptions{SaltLength: 32})
		},
	})
	if err != nil {
		t.Fatal(err)
	}
	publicKey := append(bytes.Clone(vector.publicKey[:c.MLDSA.PublicKeyLength]), x509.MarshalPKCS1PublicKey(&rsa2048.PublicKey)...)
	if ok, err := c.Verify(ctx, publicKey, message, signature); err != nil || ok {
		t.Errorf("2048-bit RSA half accepted: %v, %v", ok, err)
	}
}

func TestCompositeSign_RefusesEmptyComponent(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()
	message, vectors := loadRFCVectors(t)
	vector := vectors["MLDSA65-ECDSA-P256-SHA512"]
	software, err := vector.combination.NewSoftwareSigner(vector.privateKey)
	if err != nil {
		t.Fatal(err)
	}
	empty := func(context.Context, []byte) ([]byte, error) { return nil, nil }

	_, err = vector.combination.Sign(ctx, message, stubSigner{
		mldsa:     func(ctx context.Context, m []byte, _ string) ([]byte, error) { return empty(ctx, m) },
		classical: software.SignClassical,
	})
	assertErrorContains(t, "empty ML-DSA half", err, "ML-DSA signature of 0 bytes")
	_, err = vector.combination.Sign(ctx, message, stubSigner{mldsa: software.SignMLDSA, classical: empty})
	assertErrorContains(t, "empty classical half", err, "classical signature of 0 bytes")
}

func TestCompositeImportPrivateKey_MatchesOnlyItsPublicKey(t *testing.T) {
	requireBinary(t)
	ctx := context.Background()
	_, vectors := loadRFCVectors(t)
	vector := vectors["MLDSA87-ECDSA-P384-SHA512"]
	c := vector.combination
	publicKeySPKI := mustEncode(t, EncodeSPKI, c.OID, vector.publicKey)
	other, err := c.GenerateKeyPair(ctx)
	if err != nil {
		t.Fatal(err)
	}

	if found, ok := CombinationForSPKI(publicKeySPKI); !ok || found.Algorithm != c.Algorithm {
		t.Errorf("CombinationForSPKI = %v, %v", found.Algorithm, ok)
	}
	own, err := c.ImportPrivateKey(mustEncode(t, EncodePKCS8, c.OID, vector.privateKey))
	if err != nil || own == nil {
		t.Fatal(err)
	}
	otherSigner, err := c.ImportPrivateKey(mustEncode(t, EncodePKCS8, c.OID, other.RawPrivateKey))
	if err != nil || otherSigner == nil {
		t.Fatal(err)
	}
	if ok, err := c.PrivateKeyMatches(ctx, own, publicKeySPKI); err != nil || !ok {
		t.Errorf("own key: %v, %v", ok, err)
	}
	if ok, err := c.PrivateKeyMatches(ctx, otherSigner, publicKeySPKI); err != nil || ok {
		t.Errorf("another key: %v, %v", ok, err)
	}

	signer, err := c.ImportPrivateKey(mustEncode(t, EncodePKCS8, "1.3.6.1.5.5.7.6.45", vector.privateKey))
	if signer != nil || err != nil {
		t.Errorf("key of another combination: %v, %v", signer, err)
	}
	_, err = c.ImportPrivateKey(mustEncode(t, EncodePKCS8, c.OID, make([]byte, 32)))
	assertErrorContains(t, "seed only", err, "too short")
}

func TestCompositeImport_RSAHalfRules(t *testing.T) {
	_, vectors := loadRFCVectors(t)
	vector := vectors["MLDSA65-RSA3072-PSS-SHA512"]
	c := vector.combination
	mldsaPublicKey := vector.publicKey[:c.MLDSA.PublicKeyLength]
	seed := bytes.Repeat([]byte{7}, 32)

	rsa2048, _ := rsa.GenerateKey(rand.Reader, 2048)
	_, err := c.ImportPrivateKey(mustEncode(t, EncodePKCS8, c.OID, append(bytes.Clone(seed), x509.MarshalPKCS1PrivateKey(rsa2048)...)))
	assertErrorContains(t, "2048-bit private key", err, "not a 3072-bit key")

	rsa3072, _ := rsa.GenerateKey(rand.Reader, 3072)
	withExponent := func(e int) []byte {
		public := x509.MarshalPKCS1PublicKey(&rsa.PublicKey{N: rsa3072.N, E: e})
		return mustEncode(t, EncodeSPKI, c.OID, append(bytes.Clone(mldsaPublicKey), public...))
	}
	for _, e := range []int{1, 3} {
		_, err := c.SplitPublicKeySPKI(withExponent(e))
		assertErrorContains(t, "weak exponent", err, "public exponent")
	}
	if _, err := c.SplitPublicKeySPKI(withExponent(65537)); err != nil {
		t.Errorf("exponent 65537 rejected: %v", err)
	}

	_, err = c.SplitPublicKeySPKI(mustEncode(t, EncodeSPKI, c.OID, append(bytes.Clone(vector.publicKey), 0)))
	assertErrorContains(t, "public key with a trailing byte", err, "trailing data")
	trailing := append(append(bytes.Clone(seed), x509.MarshalPKCS1PrivateKey(rsa3072)...), 0)
	_, err = c.ImportPrivateKey(mustEncode(t, EncodePKCS8, c.OID, trailing))
	assertErrorContains(t, "private key with a trailing byte", err, "trailing data")
}

func TestCompositeImportPrivateKey_RefusesTrailingBytes(t *testing.T) {
	_, vectors := loadRFCVectors(t)
	for name, vector := range vectors {
		c := vector.combination
		pkcs8 := mustEncode(t, EncodePKCS8, c.OID, vector.privateKey)
		if signer, err := c.ImportPrivateKey(pkcs8); err != nil || signer == nil {
			t.Errorf("%s: RFC key rejected: %v", name, err)
		}
		if _, err := c.ImportPrivateKey(mustEncode(t, EncodePKCS8, c.OID, append(bytes.Clone(vector.privateKey), 0))); err == nil {
			t.Errorf("%s: byte after the classical half accepted", name)
		}
		_, err := c.ImportPrivateKey(append(bytes.Clone(pkcs8), 0))
		assertErrorContains(t, name+": byte after the PKCS#8 structure", err, "trailing data")
	}
}

func TestCompositeSplit_RefusesSmallOrderEd25519(t *testing.T) {
	_, vectors := loadRFCVectors(t)
	vector := vectors["MLDSA65-Ed25519-SHA512"]
	c := vector.combination
	mldsaPublicKey := vector.publicKey[:c.MLDSA.PublicKeyLength]

	for _, point := range []string{
		"0100000000000000000000000000000000000000000000000000000000000000",
		"0100000000000000000000000000000000000000000000000000000000000080",
		"ecffffffffffffffffffffffffffffffffffffffffffffffffffffffffffff7f",
		"26e8958fc2b227b045c3f489f2ef98f0d5dfac05d3c63339b13802886d53fc05",
	} {
		raw, _ := hex.DecodeString(point)
		_, err := c.SplitPublicKeySPKI(mustEncode(t, EncodeSPKI, c.OID, append(bytes.Clone(mldsaPublicKey), raw...)))
		assertErrorContains(t, point, err, "not a valid Ed25519")
	}

	split, err := c.SplitPublicKeySPKI(mustEncode(t, EncodeSPKI, c.OID, vector.publicKey))
	if err != nil {
		t.Fatal(err)
	}
	rebuilt, err := c.BuildPublicKeySPKI(split.MLDSASPKI, split.ClassicalSPKI)
	if err != nil || !bytes.Equal(rebuilt, mustEncode(t, EncodeSPKI, c.OID, vector.publicKey)) {
		t.Errorf("split then build does not round trip: %v", err)
	}
	if !bytes.Equal(split.MLDSAPublicKey, mldsaPublicKey) {
		t.Error("ML-DSA half differs")
	}
}

func TestCompositeSplit_RefusesShortOrTruncatedKey(t *testing.T) {
	_, vectors := loadRFCVectors(t)
	vector := vectors["MLDSA65-ECDSA-P256-SHA512"]
	c := vector.combination

	_, err := c.SplitPublicKeySPKI(mustEncode(t, EncodeSPKI, c.OID, vector.publicKey[:10]))
	assertErrorContains(t, "10 bytes", err, "too short")
	_, err = c.SplitPublicKeySPKI(mustEncode(t, EncodeSPKI, c.OID, vector.publicKey[:len(vector.publicKey)-5]))
	assertErrorContains(t, "truncated point", err, "uncompressed point")
	if _, err := c.SplitPublicKeySPKI(mustEncode(t, EncodeSPKI, c.OID, vector.publicKey)); err != nil {
		t.Errorf("RFC key rejected: %v", err)
	}
}

func TestCompositeImportPrivateKey_RefusesAlgorithmParameters(t *testing.T) {
	_, vectors := loadRFCVectors(t)
	vector := vectors["MLDSA65-ECDSA-P256-SHA512"]
	c := vector.combination
	oid, _ := parseOID(c.OID)
	pkcs8, err := asn1.Marshal(privateKeyInfo{
		Algorithm:  algorithmIdentifier{Algorithm: oid, Parameters: asn1.RawValue{FullBytes: []byte{0x05, 0x00}}},
		PrivateKey: vector.privateKey,
	})
	if err != nil {
		t.Fatal(err)
	}
	_, err = c.ImportPrivateKey(pkcs8)
	assertErrorContains(t, "NULL parameters", err, "parameters")
}

func TestAlgorithmRegistry(t *testing.T) {
	for algorithm, want := range map[string]bool{
		"ML-DSA-44": true, "ML-DSA-87": true, "SLH-DSA-SHA2-128s": true, "SLH-DSA-SHAKE-256f": true,
		"MLDSA65-Ed25519-SHA512": true, "RSA_2048": false, "EC_prime256v1": false, "": false,
	} {
		if IsAlgorithm(algorithm) != want {
			t.Errorf("IsAlgorithm(%q) = %v", algorithm, !want)
		}
	}
	if len(oidByName) != 3+12+6 || len(nameByOID) != len(oidByName) {
		t.Errorf("%d names, %d OIDs", len(oidByName), len(nameByOID))
	}
	if name, ok := OIDToName("2.16.840.1.101.3.4.3.18"); !ok || name != "ML-DSA-65" {
		t.Errorf("OIDToName = %q, %v", name, ok)
	}
	if oid, ok := NameToOID("MLDSA44-Ed25519-SHA512"); !ok || oid != "1.3.6.1.5.5.7.6.39" {
		t.Errorf("NameToOID = %q, %v", oid, ok)
	}
	if IsComposite("ML-DSA-44") || !IsComposite("MLDSA87-ECDSA-P384-SHA512") {
		t.Error("IsComposite")
	}

	spki := mustEncode(t, EncodeSPKI, "2.16.840.1.101.3.4.3.17", []byte{1, 2, 3})
	// SEQUENCE { SEQUENCE { OID, no parameters }, BIT STRING }
	if hex.EncodeToString(spki) != "3013300b0609608648016503040311030400010203" {
		t.Errorf("SPKI = %x", spki)
	}
	if name, ok := SPKIAlgorithm(spki); !ok || name != "ML-DSA-44" {
		t.Errorf("SPKIAlgorithm = %q, %v", name, ok)
	}
	if _, ok := SPKIAlgorithm([]byte("not der")); ok {
		t.Error("SPKIAlgorithm accepted garbage")
	}
	raw, err := RawKeyFromSPKI(spki)
	if err != nil || !bytes.Equal(raw, []byte{1, 2, 3}) {
		t.Errorf("RawKeyFromSPKI = %x, %v", raw, err)
	}
	pkcs8 := mustEncode(t, EncodePKCS8, "2.16.840.1.101.3.4.3.17", []byte{9})
	if hex.EncodeToString(pkcs8) != "3013020100300b0609608648016503040311040109" {
		t.Errorf("PKCS#8 = %x", pkcs8)
	}

	pemKey := PEM(bytes.Repeat([]byte{0xab}, 100), true)
	if !strings.HasPrefix(pemKey, "-----BEGIN PRIVATE KEY-----\n") || !strings.HasSuffix(pemKey, "\n-----END PRIVATE KEY-----") {
		t.Errorf("PEM = %q", pemKey)
	}
	if lines := strings.Split(pemKey, "\n"); len(lines[1]) != 64 {
		t.Errorf("PEM body line is %d characters", len(lines[1]))
	}
	if !strings.HasPrefix(PEM([]byte{1}, false), "-----BEGIN PUBLIC KEY-----\n") {
		t.Error("public PEM header")
	}
}
