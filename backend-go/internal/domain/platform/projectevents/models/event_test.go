package models_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/platform/projectevents/models"
)

func TestParseEvent_RejectsUnknownName(t *testing.T) {
	if _, err := models.ParseEvent("secret:read"); err == nil {
		t.Fatal("expected an error")
	}
	event, err := models.ParseEvent("secret:update")
	if err != nil || event != models.SecretUpdate {
		t.Fatalf("got %q, %v", event, err)
	}
}

func TestRegistrationMatches(t *testing.T) {
	payload := &models.Payload{Type: models.SecretCreate, Environment: "dev", SecretPath: "/app/db"}
	cases := []struct {
		name string
		reg  models.Registration
		want bool
	}{
		{"event only", models.Registration{Event: models.SecretCreate}, true},
		{"other event", models.Registration{Event: models.SecretDelete}, false},
		{"same environment", models.Registration{Event: models.SecretCreate, EnvironmentSlug: "dev"}, true},
		{"other environment", models.Registration{Event: models.SecretCreate, EnvironmentSlug: "prod"}, false},
		{"exact path", models.Registration{Event: models.SecretCreate, SecretPath: "/app/db"}, true},
		{"glob path", models.Registration{Event: models.SecretCreate, SecretPath: "/app/*"}, true},
		{"deep glob", models.Registration{Event: models.SecretCreate, SecretPath: "/**"}, true},
		{"root only", models.Registration{Event: models.SecretCreate, SecretPath: "/"}, false},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := tc.reg.Matches(payload); got != tc.want {
				t.Fatalf("Matches = %v, want %v", got, tc.want)
			}
		})
	}
}

func TestRegistrationPermissionPath_DefaultsToRoot(t *testing.T) {
	if got := (models.Registration{}).PermissionPath(); got != "/" {
		t.Fatalf("got %q", got)
	}
}
