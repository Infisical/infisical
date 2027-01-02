package srp

import (
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

func TestCheckClientProof_MalformedInputsMatchTypeScript(t *testing.T) {
	var f struct {
		Verifier         string `json:"verifier"`
		ServerPrivateKey string `json:"serverPrivateKey"`
		Cases            []struct {
			vectors.Outcome
			Name            string `json:"name"`
			ClientPublicKey string `json:"clientPublicKey"`
			ClientProof     string `json:"clientProof"`
		} `json:"cases"`
	}
	vectors.LoadMalformed(t, "srp", &f)
	for _, tc := range f.Cases {
		got, err := CheckClientProof(f.Verifier, f.ServerPrivateKey, tc.ClientPublicKey, tc.ClientProof)
		switch {
		case tc.OK && (err != nil || got != tc.Output):
			t.Errorf("%s: %v, %v; TypeScript %v", tc.Name, got, err, tc.Output)
		case !tc.OK && (err == nil || err.Error() != tc.Error):
			t.Errorf("%s: %v, %v; TypeScript throws %q", tc.Name, got, err, tc.Error)
		}
	}
}
