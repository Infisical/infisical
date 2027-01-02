package symmetric

import (
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

func TestDecrypt_MalformedInputsMatchTypeScript(t *testing.T) {
	var cases []struct {
		vectors.Outcome
		Name       string `json:"name"`
		Mode       string `json:"mode"`
		Key        string `json:"key"`
		Ciphertext string `json:"ciphertext"`
		IV         string `json:"iv"`
		Tag        string `json:"tag"`
	}
	vectors.LoadMalformed(t, "symmetric", &cases)
	for _, tc := range cases {
		enc := Encrypted{Ciphertext: tc.Ciphertext, IV: tc.IV, Tag: tc.Tag}
		var got string
		var err error
		if tc.Mode == "base64" {
			got, err = DecryptWithBase64Key(enc, tc.Key)
		} else {
			got, err = DecryptWithRawKey(enc, []byte(tc.Key))
		}
		name := tc.Mode + "/" + tc.Name
		switch {
		case tc.OK && err != nil:
			t.Errorf("%s: %v, TypeScript decrypts to %q", name, err, tc.Output)
		case tc.OK && got != tc.Output:
			t.Errorf("%s: %q, TypeScript %q", name, got, tc.Output)
		case !tc.OK && err == nil:
			t.Errorf("%s: decrypted to %q, TypeScript throws %q", name, got, tc.Error)
		case !tc.OK && err.Error() != tc.Error:
			t.Errorf("%s: error %q, TypeScript %q", name, err, tc.Error)
		}
	}
}
