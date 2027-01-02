package cipher

import (
	"bytes"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

func TestAlgorithmDecrypt_MalformedBlobsMatchTypeScript(t *testing.T) {
	var cases []struct {
		vectors.Outcome
		Name      string    `json:"name"`
		Algorithm Algorithm `json:"algorithm"`
		Key       string    `json:"key"`
		Blob      string    `json:"blob"`
	}
	vectors.LoadMalformed(t, "cipher", &cases)
	for _, tc := range cases {
		got, err := tc.Algorithm.Decrypt(vectors.B64(t, tc.Blob), vectors.B64(t, tc.Key))
		name := string(tc.Algorithm) + "/" + tc.Name
		switch {
		case tc.OK && err != nil:
			t.Errorf("%s: %v, TypeScript decrypts", name, err)
		case tc.OK && !bytes.Equal(got, vectors.B64(t, tc.Output.(string))):
			t.Errorf("%s: %q, TypeScript %v", name, got, tc.Output)
		case !tc.OK && err == nil:
			t.Errorf("%s: decrypted to %q, TypeScript throws %q", name, got, tc.Error)
		}
	}
}
