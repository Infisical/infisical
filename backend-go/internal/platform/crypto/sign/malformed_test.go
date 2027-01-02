package sign

import (
	"context"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
	"github.com/infisical/api/internal/platform/crypto/pqcopenssl"
)

func TestVerify_MalformedSignaturesAndKeysMatchTypeScript(t *testing.T) {
	verifyMalformedVectors(t, "sign")
}

func TestVerify_MalformedMLDSASignaturesAndKeysMatchTypeScript(t *testing.T) {
	if availability := pqcopenssl.Check(context.Background()); !availability.Available {
		t.Skipf("PQC OpenSSL unavailable: %s", availability.Reason)
	}
	verifyMalformedVectors(t, "signPqc")
}

func verifyMalformedVectors(t *testing.T, section string) {
	t.Helper()
	var cases []struct {
		vectors.Outcome
		Name             string           `json:"name"`
		KeyAlgorithm     KeyAlgorithm     `json:"keyAlgorithm"`
		SigningAlgorithm SigningAlgorithm `json:"signingAlgorithm"`
		Data             string           `json:"data"`
		Signature        string           `json:"signature"`
		PublicKey        string           `json:"publicKey"`
	}
	vectors.LoadMalformed(t, section, &cases)
	if len(cases) == 0 {
		t.Fatal("no vectors")
	}
	for i := range cases {
		tc := &cases[i]
		got, err := New(tc.KeyAlgorithm).Verify(context.Background(),
			vectors.B64(t, tc.Data), vectors.B64(t, tc.Signature), vectors.B64(t, tc.PublicKey), tc.SigningAlgorithm, false)
		name := string(tc.SigningAlgorithm) + "/" + tc.Name
		switch {
		case tc.OK && (err != nil || got != tc.Output):
			t.Errorf("%s: %v, %v; TypeScript %v", name, got, err, tc.Output)
		case !tc.OK && err == nil:
			t.Errorf("%s: %v; TypeScript throws %q", name, got, tc.Error)
		}
	}
}
