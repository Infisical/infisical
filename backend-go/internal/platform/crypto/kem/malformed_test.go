package kem

import (
	"context"
	"encoding/base64"
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

func TestMalformedInputMatchesTypeScript(t *testing.T) {
	requireBinary(t)
	var cases []struct {
		vectors.Outcome
		Algorithm Algorithm `json:"algorithm"`
		Operation string    `json:"operation"`
		Name      string    `json:"name"`
		Key       string    `json:"key"`
		Input     string    `json:"input"`
	}
	vectors.LoadMalformed(t, "kem", &cases)
	if len(cases) == 0 {
		t.Fatal("no vectors")
	}
	ctx := context.Background()
	for _, tc := range cases {
		service, err := New(tc.Algorithm)
		if err != nil {
			t.Fatal(err)
		}
		key, input := vectors.B64(t, tc.Key), vectors.B64(t, tc.Input)
		var got []byte
		// Encapsulation is randomized, so only its outcome is comparable.
		deterministic := true
		switch tc.Operation {
		case "decapsulate":
			got, err = service.Decapsulate(ctx, key, input)
		case "unwrap":
			got, err = service.UnwrapKey(ctx, key, input)
		case "encapsulate":
			deterministic = false
			encapsulated, encapsulateErr := service.Encapsulate(ctx, key)
			got, err = encapsulated.Ciphertext, encapsulateErr
		case "wrap":
			deterministic = false
			got, err = service.WrapKey(ctx, key, input)
		default:
			t.Fatalf("unknown operation %q", tc.Operation)
		}

		name := string(tc.Algorithm) + "/" + tc.Operation + "/" + tc.Name
		switch {
		case tc.OK && err != nil:
			t.Errorf("%s: %v; TypeScript succeeds", name, err)
		case tc.OK && deterministic && base64.StdEncoding.EncodeToString(got) != tc.Output:
			t.Errorf("%s: output differs from TypeScript", name)
		case !tc.OK && err == nil:
			t.Errorf("%s: succeeded; TypeScript throws %q", name, tc.Error)
		// OpenSSL failures quote a temporary path and a thread id.
		case !tc.OK && !strings.HasPrefix(tc.Error, "PQC OpenSSL") && !strings.EqualFold(err.Error(), tc.Error):
			t.Errorf("%s: %q; TypeScript throws %q", name, err, tc.Error)
		}
	}
}
