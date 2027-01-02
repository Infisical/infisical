package hmac

import (
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

func TestVerifyMAC_MalformedMACsMatchTypeScript(t *testing.T) {
	var cases []struct {
		vectors.Outcome
		Name      string    `json:"name"`
		Algorithm Algorithm `json:"algorithm"`
		Key       string    `json:"key"`
		Data      string    `json:"data"`
		MAC       string    `json:"mac"`
	}
	vectors.LoadMalformed(t, "hmac", &cases)
	for _, tc := range cases {
		service, err := New(tc.Algorithm)
		if err != nil {
			t.Fatal(err)
		}
		got := service.VerifyMAC(vectors.B64(t, tc.Data), vectors.B64(t, tc.MAC), vectors.B64(t, tc.Key))
		if !tc.OK || got != tc.Output {
			t.Errorf("%s/%s: %v, TypeScript %+v", tc.Algorithm, tc.Name, got, tc.Outcome)
		}
	}
}
