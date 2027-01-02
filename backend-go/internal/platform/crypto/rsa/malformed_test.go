package rsa

import (
	"bytes"
	"encoding/base64"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

func TestDecrypt_MalformedInputMatchesTypeScript(t *testing.T) {
	var cases []struct {
		vectors.Outcome
		Scheme     string `json:"scheme"`
		Name       string `json:"name"`
		Ciphertext string `json:"ciphertext"`
		PrivateKey string `json:"privateKey"`
		Hash       string `json:"hash"`
		Label      string `json:"label"`
	}
	vectors.LoadMalformed(t, "rsaDecrypt", &cases)
	if len(cases) == 0 {
		t.Fatal("no vectors")
	}
	for _, tc := range cases {
		ciphertext, privateKey := vectors.B64(t, tc.Ciphertext), vectors.B64(t, tc.PrivateKey)
		var got []byte
		var err error
		if tc.Scheme == "pkcs1" {
			got, err = PKCS1Decrypt(ciphertext, privateKey)
		} else {
			got, err = OAEPDecrypt(ciphertext, privateKey, tc.Hash, vectors.B64(t, tc.Label))
		}
		name := tc.Scheme + "/" + tc.Name
		switch {
		case tc.OK && err != nil:
			t.Errorf("%s: %v; TypeScript decrypts", name, err)
		case tc.OK && base64.StdEncoding.EncodeToString(got) != tc.Output:
			t.Errorf("%s: decrypted to other bytes than TypeScript", name)
		case !tc.OK && err == nil:
			t.Errorf("%s: decrypted to %d bytes; TypeScript throws %q", name, len(got), tc.Error)
		case !tc.OK && isDigestError(tc.Error) && err.Error() != tc.Error:
			t.Errorf("%s: %q; TypeScript throws %q", name, err, tc.Error)
		}
	}
}

// Node words these itself; every other failure text comes from OpenSSL or
// node-forge and is not reproduced.
func isDigestError(message string) bool {
	return message == "Invalid digest" || message == "Invalid digest used" || message == "Unsupported crypto operation"
}

func TestVerify_MalformedInputMatchesTypeScript(t *testing.T) {
	var cases []struct {
		vectors.Outcome
		Name        string `json:"name"`
		Data        string `json:"data"`
		Signature   string `json:"signature"`
		Certificate string `json:"certificate"`
		Digest      string `json:"digest"`
	}
	vectors.LoadMalformed(t, "rsaVerify", &cases)
	if len(cases) == 0 {
		t.Fatal("no vectors")
	}
	for _, tc := range cases {
		certificate := vectors.B64(t, tc.Certificate)
		before := bytes.Clone(certificate)
		got, err := Verify(vectors.B64(t, tc.Data), vectors.B64(t, tc.Signature), certificate, tc.Digest)
		switch {
		case tc.OK && (err != nil || got != tc.Output):
			t.Errorf("%s: %v, %v; TypeScript %v", tc.Name, got, err, tc.Output)
		case !tc.OK && (err == nil || got):
			t.Errorf("%s: %v; TypeScript throws %q", tc.Name, got, tc.Error)
		case !tc.OK && isDigestError(tc.Error) && err.Error() != tc.Error:
			t.Errorf("%s: %q; TypeScript throws %q", tc.Name, err, tc.Error)
		}
		if !bytes.Equal(certificate, before) {
			t.Errorf("%s: certificate bytes were modified", tc.Name)
		}
	}
}
