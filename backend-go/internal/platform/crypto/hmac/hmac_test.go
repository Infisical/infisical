package hmac

import (
	"bytes"
	"errors"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
	"github.com/infisical/api/internal/platform/errutil"
)

func TestGenerateMAC_MatchesTypeScript(t *testing.T) {
	var f struct {
		Key  string
		Data string
		MACs []struct {
			Algorithm     Algorithm
			KeyByteLength int
			MAC           string `json:"mac"`
		} `json:"macs"`
	}
	vectors.Load(t, "hmac", &f)
	if len(f.MACs) != len(Algorithms) {
		t.Fatalf("%d vectors for %d algorithms", len(f.MACs), len(Algorithms))
	}
	key, data := vectors.B64(t, f.Key), vectors.B64(t, f.Data)

	for _, tc := range f.MACs {
		svc, err := New(tc.Algorithm)
		if err != nil {
			t.Fatal(err)
		}
		want := vectors.B64(t, tc.MAC)
		if got := svc.GenerateMAC(data, key); !bytes.Equal(got, want) {
			t.Errorf("%s: MAC mismatch", tc.Algorithm)
		}
		if !svc.VerifyMAC(data, want, key) {
			t.Errorf("%s: rejected the TS MAC", tc.Algorithm)
		}
		if svc.VerifyMAC(append([]byte("x"), data...), want, key) {
			t.Errorf("%s: accepted a MAC for other data", tc.Algorithm)
		}
		if svc.VerifyMAC(data, want[:len(want)-1], key) {
			t.Errorf("%s: accepted a truncated MAC", tc.Algorithm)
		}
		if svc.KeyByteLength() != tc.KeyByteLength || len(svc.GenerateKeyMaterial()) != tc.KeyByteLength {
			t.Errorf("%s: key length %d, want %d", tc.Algorithm, svc.KeyByteLength(), tc.KeyByteLength)
		}
	}
}

func TestNew_RejectsUnknownAlgorithm(t *testing.T) {
	_, err := New("HMAC_MD5")
	var appErr *errutil.Error
	if !errors.As(err, &appErr) || appErr.Status != 400 || appErr.Message != "Unsupported HMAC algorithm: HMAC_MD5" {
		t.Fatalf("err = %v", err)
	}
}
