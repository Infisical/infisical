package rsa

import (
	"bytes"
	"crypto"
	"crypto/rand"
	stdrsa "crypto/rsa"
	"crypto/sha1" //nolint:gosec // exercising the digest a legacy SCEP client picks
	"crypto/x509"
	"crypto/x509/pkix"
	"math/big"
	"testing"
	"time"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

type fixture struct {
	PrivateKeyDer, PublicKeyDer, Message string
	PKCS1Ciphertext                      string `json:"pkcs1Ciphertext"`
	OAEPSha256Ciphertext                 string `json:"oaepSha256Ciphertext"`
	Signature                            string
}

func load(t *testing.T) fixture {
	var f fixture
	vectors.Load(t, "rsa", &f)
	return f
}

func selfSigned(t *testing.T, privateKeyDER []byte) []byte {
	t.Helper()
	private, err := parsePrivateKey(privateKeyDER)
	if err != nil {
		t.Fatal(err)
	}
	template := &x509.Certificate{
		SerialNumber: big.NewInt(1),
		Subject:      pkix.Name{CommonName: "scep client"},
		NotBefore:    time.Now().Add(-time.Hour),
		NotAfter:     time.Now().Add(time.Hour),
	}
	der, err := x509.CreateCertificate(rand.Reader, template, template, &private.PublicKey, private)
	if err != nil {
		t.Fatal(err)
	}
	return der
}

func TestDecrypt_TypeScriptCiphertexts(t *testing.T) {
	f := load(t)
	private, message := vectors.B64(t, f.PrivateKeyDer), vectors.B64(t, f.Message)

	got, err := PKCS1Decrypt(vectors.B64(t, f.PKCS1Ciphertext), private)
	if err != nil || !bytes.Equal(got, message) {
		t.Errorf("PKCS#1 v1.5: %q, %v", got, err)
	}

	got, err = OAEPDecrypt(vectors.B64(t, f.OAEPSha256Ciphertext), private, "sha256", nil)
	if err != nil || !bytes.Equal(got, message) {
		t.Errorf("OAEP: %q, %v", got, err)
	}
	if _, err := OAEPDecrypt(vectors.B64(t, f.OAEPSha256Ciphertext), private, "sha1", nil); err == nil {
		t.Error("OAEP decrypted with the wrong digest")
	}
	if _, err := OAEPDecrypt(vectors.B64(t, f.OAEPSha256Ciphertext), private, "sha256", []byte("label")); err == nil {
		t.Error("OAEP decrypted with the wrong label")
	}
}

func TestPKCS1Encrypt_RoundTrip(t *testing.T) {
	f := load(t)
	message := []byte("content encryption key")

	sealed, err := PKCS1Encrypt(message, vectors.B64(t, f.PublicKeyDer))
	if err != nil {
		t.Fatal(err)
	}
	got, err := PKCS1Decrypt(sealed, vectors.B64(t, f.PrivateKeyDer))
	if err != nil || !bytes.Equal(got, message) {
		t.Fatalf("got %q, %v", got, err)
	}
}

func TestSignAndVerify(t *testing.T) {
	f := load(t)
	private, message := vectors.B64(t, f.PrivateKeyDer), vectors.B64(t, f.Message)
	certificate := selfSigned(t, private)

	// PKCS#1 v1.5 signatures are deterministic, so Go must reproduce the TS bytes.
	signature, err := Sign(message, private)
	if err != nil || !bytes.Equal(signature, vectors.B64(t, f.Signature)) {
		t.Fatalf("signature differs from TS: %v", err)
	}

	for _, digest := range []string{"sha256", "SHA256", "sha-256"} {
		if ok, err := Verify(message, signature, certificate, digest); err != nil || !ok {
			t.Errorf("digest %q: %v, %v", digest, ok, err)
		}
	}
	if ok, err := Verify(append(message, 'x'), signature, certificate, "sha256"); err != nil || ok {
		t.Errorf("tampered data: %v, %v", ok, err)
	}
	if ok, err := Verify(message, signature, certificate, "sha1"); err != nil || ok {
		t.Errorf("wrong digest: %v, %v", ok, err)
	}

	key, _ := parsePrivateKey(private)
	sha1Digest := sha1.Sum(message) //nolint:gosec // see import
	sha1Signature, err := stdrsa.SignPKCS1v15(rand.Reader, key, crypto.SHA1, sha1Digest[:])
	if err != nil {
		t.Fatal(err)
	}
	if ok, err := Verify(message, sha1Signature, certificate, "SHA1"); err != nil || !ok {
		t.Errorf("sha1 signature: %v, %v", ok, err)
	}
}

func TestRejections(t *testing.T) {
	f := load(t)
	private := vectors.B64(t, f.PrivateKeyDer)

	if _, err := PKCS1Decrypt([]byte("short"), private); err == nil {
		t.Error("decrypted garbage")
	}
	if _, err := PKCS1Decrypt(vectors.B64(t, f.PKCS1Ciphertext), []byte("not a key")); err == nil {
		t.Error("accepted a malformed private key")
	}
	if _, err := PKCS1Encrypt([]byte("k"), []byte("not a key")); err == nil {
		t.Error("accepted a malformed public key")
	}
	if _, err := Sign([]byte("m"), []byte("not a key")); err == nil {
		t.Error("signed with a malformed key")
	}
	if _, err := Verify([]byte("m"), []byte("s"), []byte("not a certificate"), "sha256"); err == nil {
		t.Error("accepted a malformed certificate")
	}
	if _, err := Verify([]byte("m"), []byte("s"), selfSigned(t, private), "md4"); err == nil {
		t.Error("accepted an unknown digest")
	}
}
