package b64

import (
	"encoding/hex"
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

func TestIsBase64_MatchesTypeScript(t *testing.T) {
	var fixture struct {
		IsBase64 []struct {
			Input   string
			Options struct {
				URLSafe bool  `json:"urlSafe"`
				Padding *bool `json:"padding"`
			}
			Valid bool
		}
	}
	vectors.Load(t, "base64", &fixture)
	if len(fixture.IsBase64) == 0 {
		t.Fatal("no vectors")
	}
	for _, tc := range fixture.IsBase64 {
		got := IsBase64(tc.Input, Options{URLSafe: tc.Options.URLSafe, Padding: tc.Options.Padding})
		if got != tc.Valid {
			t.Errorf("IsBase64(%q, %+v) = %v, want %v", tc.Input, tc.Options, got, tc.Valid)
		}
	}
}

func TestDecodeLenient_MatchesNodeBuffer(t *testing.T) {
	var fixture struct {
		Sizes []struct {
			Input   string
			Size    int
			Decoded string
		}
	}
	vectors.Load(t, "base64", &fixture)
	for _, tc := range fixture.Sizes {
		if got := hex.EncodeToString(DecodeLenient(tc.Input)); got != tc.Decoded {
			t.Errorf("DecodeLenient(%q) = %s, want %s", tc.Input, got, tc.Decoded)
		}
		if got := SizeInBytes(tc.Input); got != tc.Size {
			t.Errorf("SizeInBytes(%q) = %d, want %d", tc.Input, got, tc.Size)
		}
	}
}
