package models_test

import (
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/pam/pamsession/models"
)

func TestParseDurationMatchesMS(t *testing.T) {
	cases := map[string]time.Duration{
		"1h": time.Hour, "30m": 30 * time.Minute, "90s": 90 * time.Second, "1.5h": 90 * time.Minute,
		"2 days": 48 * time.Hour, "1w": 7 * 24 * time.Hour, "500": 500 * time.Millisecond, "10 mins": 10 * time.Minute,
	}
	for in, want := range cases {
		got, ok := models.ParseDuration(in)
		if !ok || got != want {
			t.Errorf("ParseDuration(%q) = %v, %v; want %v", in, got, ok, want)
		}
	}
	for _, in := range []string{"", "soon", "1 fortnight", "h1"} {
		if _, ok := models.ParseDuration(in); ok {
			t.Errorf("ParseDuration(%q) should fail", in)
		}
	}
}

func TestCLISupportsDirectTransport(t *testing.T) {
	cases := map[string]bool{
		"cli/0.43.131": true, "cli/0.44.0": true, "cli/1.0.0": true, "cli/devel": true,
		"cli/0.43.130": false, "cli/0.42.999": false, "Mozilla/5.0": false, "": false,
	}
	for ua, want := range cases {
		if got := models.CLISupportsDirectTransport(ua); got != want {
			t.Errorf("CLISupportsDirectTransport(%q) = %v", ua, got)
		}
	}
}

func TestResolveSelectedHostWindowsAD(t *testing.T) {
	details := map[string]any{"hosts": []any{"dc1.corp", "dc2.corp"}}
	host, err := models.ResolveSelectedHost("windows-ad", details, nil)
	if err != nil || host == nil || *host != "dc1.corp" {
		t.Fatalf("default host %v %v", host, err)
	}
	other := "evil.corp"
	if _, err := models.ResolveSelectedHost("windows-ad", details, &other); err == nil || err.Error() == "" {
		t.Fatal("want host outside the allow-list refused")
	}
	if host, err := models.ResolveSelectedHost("postgres", map[string]any{"host": "db"}, nil); err != nil || host != nil {
		t.Fatalf("non-AD host %v %v", host, err)
	}
}
