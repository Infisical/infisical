package licensesig

import (
	"crypto/x509"
	"encoding/pem"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

func TestVerifyWith_MalformedSignatureEncodingsMatchTypeScript(t *testing.T) {
	var f struct {
		PublicKeyPEM string `json:"publicKeyPem"`
		Contents     string `json:"contents"`
		Cases        []struct {
			Name      string `json:"name"`
			Signature string `json:"signature"`
			Valid     bool   `json:"valid"`
		} `json:"cases"`
	}
	vectors.LoadMalformed(t, "licenseSignature", &f)
	block, _ := pem.Decode([]byte(f.PublicKeyPEM))
	key, err := x509.ParsePKCS1PublicKey(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range f.Cases {
		if got := verifyWith(key, f.Contents, tc.Signature); got != tc.Valid {
			t.Errorf("%s: verified = %v, TypeScript = %v", tc.Name, got, tc.Valid)
		}
	}
}
