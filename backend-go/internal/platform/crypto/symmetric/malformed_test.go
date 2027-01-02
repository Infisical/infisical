package symmetric

import (
	"fmt"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/b64"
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
		// Node still verifies a tag cut to 4, 8 or 12-15 bytes (deprecated as
		// DEP0182). Go refuses every tag that is not the full 16 bytes, with
		// the message Node uses for the lengths it already rejects.
		if tagLength := len(b64.DecodeLenient(tc.Tag)); tc.OK && tagLength != tagSize {
			if want := fmt.Sprintf("Invalid authentication tag length: %d", tagLength); err == nil || err.Error() != want {
				t.Errorf("%s: %q, %v; want %q", name, got, err, want)
			}
			continue
		}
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
