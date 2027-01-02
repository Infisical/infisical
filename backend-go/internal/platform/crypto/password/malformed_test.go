package password

import (
	"testing"

	"github.com/infisical/api/internal/platform/crypto/internal/vectors"
)

func TestCompare_MalformedHashesMatchTypeScript(t *testing.T) {
	var cases []struct {
		vectors.Outcome
		Name     string `json:"name"`
		Scheme   string `json:"scheme"`
		Password string `json:"password"`
		Hash     string `json:"hash"`
	}
	vectors.LoadMalformed(t, "password", &cases)
	for _, tc := range cases {
		compare := CompareBcrypt
		if tc.Scheme == "fips" {
			compare = CompareFIPS
		}
		if !tc.OK {
			t.Fatalf("%s/%s: TypeScript threw %q; comparisons are expected to return false", tc.Scheme, tc.Name, tc.Error)
		}
		if got := compare(tc.Password, tc.Hash); got != tc.Output {
			t.Errorf("%s/%s: %v, TypeScript %v", tc.Scheme, tc.Name, got, tc.Output)
		}
	}
}
