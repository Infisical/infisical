package pagerduty_test

import (
	"strings"
	"testing"

	"github.com/infisical/api/internal/platform/pagerduty"
)

func TestIsIntegrationKey(t *testing.T) {
	cases := map[string]bool{
		strings.Repeat("a1", 16):        true,
		strings.Repeat("A1", 16):        true,
		strings.Repeat("a1", 15):        false,
		strings.Repeat("a1", 16) + "0":  false,
		strings.Repeat("g1", 16):        false,
		strings.Repeat("a1", 16) + "\n": false,
		"":                              false,
	}
	for key, want := range cases {
		if got := pagerduty.IsIntegrationKey(key); got != want {
			t.Errorf("IsIntegrationKey(%q) = %v, want %v", key, got, want)
		}
	}
}
