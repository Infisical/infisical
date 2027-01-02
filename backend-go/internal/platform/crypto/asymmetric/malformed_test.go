package asymmetric

import (
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

func TestDecrypt_MalformedInputsMatchTypeScript(t *testing.T) {
	var cases []struct {
		vectors.Outcome
		Name       string `json:"name"`
		Scheme     string `json:"scheme"`
		Ciphertext string `json:"ciphertext"`
		Nonce      string `json:"nonce"`
		PublicKey  string `json:"publicKey"`
		PrivateKey string `json:"privateKey"`
	}
	vectors.LoadMalformed(t, "asymmetric", &cases)
	for _, tc := range cases {
		in := DecryptInput{Ciphertext: tc.Ciphertext, Nonce: tc.Nonce, PublicKey: tc.PublicKey, PrivateKey: tc.PrivateKey}
		decrypt := DecryptNaCl
		if tc.Scheme == "fips" {
			decrypt = DecryptFIPS
		}
		got, err := decrypt(in)
		name := tc.Scheme + "/" + tc.Name
		switch {
		case tc.OK && err != nil:
			t.Errorf("%s: %v, TypeScript decrypts to %q", name, err, tc.Output)
		case tc.OK && got != tc.Output:
			t.Errorf("%s: %q, TypeScript %q", name, got, tc.Output)
		case !tc.OK && err == nil:
			t.Errorf("%s: decrypted to %q, TypeScript throws %q", name, got, tc.Error)
		// "error:..." is OpenSSL's own text for a key it cannot parse.
		case !tc.OK && !strings.HasPrefix(tc.Error, "error:") && err.Error() != tc.Error:
			t.Errorf("%s: error %q, TypeScript %q", name, err, tc.Error)
		}
	}
}
