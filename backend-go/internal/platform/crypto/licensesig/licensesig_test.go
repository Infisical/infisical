package licensesig

import (
	"crypto"
	"crypto/rand"
	"crypto/rsa"
	"crypto/sha256"
	"encoding/base64"
	"testing"
)

func TestVerify_EmbeddedKeyRejectsForgedLicense(t *testing.T) {
	if _, err := publicKey(); err != nil {
		t.Fatalf("embedded key does not parse: %v", err)
	}
	forger, _ := rsa.GenerateKey(rand.Reader, 2048)
	contents := `{"customerId":"forged"}`
	digest := sha256.Sum256([]byte(contents))
	signature, _ := rsa.SignPKCS1v15(rand.Reader, forger, crypto.SHA256, digest[:])

	for name, sig := range map[string]string{
		"signed by another key": base64.StdEncoding.EncodeToString(signature),
		"empty":                 "",
		"not base64":            "!!!",
	} {
		if ok, err := Verify(contents, sig); err != nil || ok {
			t.Errorf("%s: %v, %v", name, ok, err)
		}
	}
}

func TestVerifyWith(t *testing.T) {
	key, _ := rsa.GenerateKey(rand.Reader, 2048)
	contents := `{"customerId":"abc","features":{"rbac":true}}`
	digest := sha256.Sum256([]byte(contents))
	raw, _ := rsa.SignPKCS1v15(rand.Reader, key, crypto.SHA256, digest[:])
	signature := base64.StdEncoding.EncodeToString(raw)

	if !verifyWith(&key.PublicKey, contents, signature) {
		t.Error("valid signature rejected")
	}
	if verifyWith(&key.PublicKey, contents+" ", signature) {
		t.Error("signature verified for different contents")
	}
	pss, _ := rsa.SignPSS(rand.Reader, key, crypto.SHA256, digest[:], nil)
	if verifyWith(&key.PublicKey, contents, base64.StdEncoding.EncodeToString(pss)) {
		t.Error("PSS signature accepted; licenses are PKCS#1 v1.5")
	}
}
