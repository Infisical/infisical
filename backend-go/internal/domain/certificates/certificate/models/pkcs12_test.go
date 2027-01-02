package models

import (
	"bytes"
	"crypto/aes"
	"crypto/cipher"
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/hmac"
	"crypto/pbkdf2"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha1" //nolint:gosec // verifying a PKCS#12 MAC.
	"crypto/x509"
	"crypto/x509/pkix"
	"encoding/asn1"
	"encoding/pem"
	"math/big"
	"strings"
	"testing"
	"time"
)

func testCertAndKey(t *testing.T, key any, pub any) (string, string) {
	t.Helper()
	tpl := &x509.Certificate{SerialNumber: big.NewInt(7), Subject: pkix.Name{CommonName: "p12.example.com"},
		NotBefore: time.Now().Add(-time.Hour), NotAfter: time.Now().Add(time.Hour)}
	der, err := x509.CreateCertificate(rand.Reader, tpl, tpl, pub, key)
	if err != nil {
		t.Fatal(err)
	}
	keyDER, err := x509.MarshalPKCS8PrivateKey(key)
	if err != nil {
		t.Fatal(err)
	}
	return string(pem.EncodeToMemory(&pem.Block{Type: "CERTIFICATE", Bytes: der})),
		string(pem.EncodeToMemory(&pem.Block{Type: "PRIVATE KEY", Bytes: keyDER}))
}

type contentInfo struct {
	Type    asn1.ObjectIdentifier
	Content []byte `asn1:"explicit,tag:0"`
}

type pfx struct {
	Version  int
	AuthSafe contentInfo
	MacData  struct {
		Mac struct {
			Algorithm struct{ Algorithm asn1.ObjectIdentifier }
			Digest    []byte
		}
		Salt       []byte
		Iterations int
	}
}

type safeBagT struct {
	ID    asn1.ObjectIdentifier
	Value asn1.RawValue `asn1:"explicit,tag:0"`
	Attrs asn1.RawValue `asn1:"optional"`
}

func TestEncodePKCS12_MacVerifiesAndKeyDecrypts(t *testing.T) {
	key, err := rsa.GenerateKey(rand.Reader, 2048)
	if err != nil {
		t.Fatal(err)
	}
	certPEM, keyPEM := testCertAndKey(t, key, &key.PublicKey)
	const password = "Secr3t-pässword!"
	out, err := EncodePKCS12(PKCS12Input{CertificatePEM: certPEM, ChainPEM: certPEM, PrivateKeyPEM: keyPEM, Password: password, Alias: "my-cert"})
	if err != nil {
		t.Fatal(err)
	}
	var p pfx
	if _, err := asn1.Unmarshal(out, &p); err != nil {
		t.Fatal(err)
	}
	if p.Version != 3 || p.MacData.Iterations != pkcs12IterationCount || len(p.MacData.Salt) != pkcs12SaltBytes {
		t.Fatalf("pfx = %+v", p)
	}
	authSafe := p.AuthSafe.Content
	mac := hmac.New(sha1.New, pkcs12KDF(bmpPassword(password), p.MacData.Salt, 3, pkcs12IterationCount, 20))
	mac.Write(authSafe)
	if !hmac.Equal(mac.Sum(nil), p.MacData.Mac.Digest) {
		t.Fatal("MAC does not verify")
	}

	var safes []contentInfo
	if _, err := asn1.Unmarshal(authSafe, &safes); err != nil || len(safes) != 2 {
		t.Fatalf("authenticated safe = %d, %v", len(safes), err)
	}
	certContents, keyContents := safes[0].Content, safes[1].Content
	var certBags, keyBags []safeBagT
	if _, err := asn1.Unmarshal(certContents, &certBags); err != nil || len(certBags) != 2 {
		t.Fatalf("cert bags = %d, %v", len(certBags), err)
	}
	if _, err := asn1.Unmarshal(keyContents, &keyBags); err != nil || len(keyBags) != 1 {
		t.Fatalf("key bags = %d, %v", len(keyBags), err)
	}

	var shrouded struct {
		Algorithm struct {
			ID     asn1.ObjectIdentifier
			Params struct {
				KDF struct {
					ID     asn1.ObjectIdentifier
					Params struct {
						Salt       []byte
						Iterations int
					}
				}
				Scheme struct {
					ID asn1.ObjectIdentifier
					IV []byte
				}
			}
		}
		Data []byte
	}
	if _, err := asn1.Unmarshal(keyBags[0].Value.Bytes, &shrouded); err != nil {
		t.Fatal(err)
	}
	dk, err := pbkdf2.Key(sha1.New, string(forgeBinaryPassword(password)), shrouded.Algorithm.Params.KDF.Params.Salt, pkcs12IterationCount, 32)
	if err != nil {
		t.Fatal(err)
	}
	block, _ := aes.NewCipher(dk)
	plain := make([]byte, len(shrouded.Data))
	cipher.NewCBCDecrypter(block, shrouded.Algorithm.Params.Scheme.IV).CryptBlocks(plain, shrouded.Data)
	plain = plain[:len(plain)-int(plain[len(plain)-1])]
	decrypted, err := x509.ParsePKCS8PrivateKey(plain)
	if err != nil || !decrypted.(*rsa.PrivateKey).Equal(key) {
		t.Fatalf("decrypted key = %v", err)
	}
	if !bytes.Contains(certBags[0].Attrs.FullBytes, bmpString("my-cert")) {
		t.Fatal("alias missing from the certificate bag")
	}
}

func TestEncodePKCS12_RefusesNonRSAKey(t *testing.T) {
	key, err := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	if err != nil {
		t.Fatal(err)
	}
	certPEM, keyPEM := testCertAndKey(t, key, &key.PublicKey)
	_, err = EncodePKCS12(PKCS12Input{CertificatePEM: certPEM, PrivateKeyPEM: keyPEM, Password: "x", Alias: "a"})
	if err == nil || !strings.Contains(err.Error(), "PKCS#12 export is not supported for this key type") {
		t.Fatalf("err = %v", err)
	}
}

func TestPKCS12KDF_RFCVector(t *testing.T) {
	// Known answer from the PKCS#12 test vectors: password "smeg", salt 0A58CF64530D823F, id 1, 1 iteration.
	salt := []byte{0x0a, 0x58, 0xcf, 0x64, 0x53, 0x0d, 0x82, 0x3f}
	got := pkcs12KDF(bmpPassword("smeg"), salt, 1, 1, 24)
	want := []byte{0x8a, 0xaa, 0xe6, 0x29, 0x7b, 0x6c, 0xb0, 0x46, 0x42, 0xab, 0x5b, 0x07, 0x78, 0x51, 0x28, 0x4e,
		0xb7, 0x12, 0x8f, 0x1a, 0x2a, 0x7f, 0xbc, 0xa3}
	if !bytes.Equal(got, want) {
		t.Fatalf("kdf = %x", got)
	}
}

func TestIsCompositeSigned_PlainCertificateIsNot(t *testing.T) {
	key, _ := ecdsa.GenerateKey(elliptic.P256(), rand.Reader)
	certPEM, _ := testCertAndKey(t, key, &key.PublicKey)
	if IsCompositeSigned(certPEM, "") {
		t.Fatal("an ECDSA certificate is not composite")
	}
	if !underArc([]int{1, 3, 6, 1, 5, 5, 7, 6, 37}) {
		t.Fatal("composite OID not recognized")
	}
}
