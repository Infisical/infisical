package models_test

import (
	"strings"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsdashboard/models"
)

func TestParseEnvironmentList(t *testing.T) {
	got, err := models.ParseEnvironmentList("dev,,prod")
	if err != nil || len(got) != 2 || got[0] != "dev" || got[1] != "prod" {
		t.Fatal(got, err)
	}
	for _, bad := range []string{"", ",", "Dev", "dev,has space", strings.Repeat("a", 65), strings.Repeat("a,", 101)} {
		if _, err := models.ParseEnvironmentList(bad); err == nil {
			t.Errorf("%q: want validation error", bad)
		}
	}
}

func TestValidateSecretName(t *testing.T) {
	if err := models.ValidateSecretName("DB_URL", "secretKey"); err != nil {
		t.Fatal(err)
	}
	for _, bad := range []string{"", "a:b", "a/b", strings.Repeat("x", 501)} {
		if err := models.ValidateSecretName(bad, "secretKey"); err == nil {
			t.Errorf("%q: want validation error", bad)
		}
	}
}

func TestCanonicalSecretPath(t *testing.T) {
	for in, want := range map[string]string{"": "/", "/": "/", "//a//b/": "/a/b", "a": "/a"} {
		if got := models.CanonicalSecretPath(in); got != want {
			t.Errorf("%q: got %q want %q", in, got, want)
		}
	}
}
