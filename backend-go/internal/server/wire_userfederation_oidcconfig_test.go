package server

import (
	"net"
	"testing"
)

func TestSavedURLCheck(t *testing.T) {
	check := savedURLCheck{resolver: net.DefaultResolver}
	refused := map[string]string{
		"http://127.0.0.1/jwks":             "Local IPs not allowed as URL",
		"https://10.1.2.3/token":            "Local IPs not allowed as URL",
		"https://[::1]/token":               "Local IPs not allowed as URL",
		"http://localhost:8080/.well-known": "Local IPs not allowed as URL",
		"https://user:pass@8.8.8.8/":        "URLs with user credentials (e.g., user:pass@) are not allowed",
	}
	for raw, message := range refused {
		if err := check.AssertURLAllowed(t.Context(), raw); err == nil || err.Error() != message {
			t.Errorf("%s: got %v, want %q", raw, err, message)
		}
	}
	if err := check.AssertURLAllowed(t.Context(), "https://8.8.8.8/jwks"); err != nil {
		t.Errorf("a public address was refused: %v", err)
	}
	if err := (savedURLCheck{allowInternal: true}).AssertURLAllowed(t.Context(), "http://10.1.2.3/"); err != nil {
		t.Errorf("internal addresses were refused while allowed: %v", err)
	}
	if err := (savedURLCheck{skip: true}).AssertURLAllowed(t.Context(), "http://localhost/"); err != nil {
		t.Errorf("development mode refused a URL: %v", err)
	}
}
