package models_test

import (
	"errors"
	"reflect"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/secretsmanager/auditreport/models"
)

var now = time.Date(2024, 3, 31, 12, 0, 0, 0, time.UTC)

func TestParseConfigs_Defaults(t *testing.T) {
	got, err := models.ParseConfigs([]models.RequestedConfig{
		{Type: "STALE_SECRETS", Inputs: map[string]any{}},
		{Type: "DUPLICATE_SECRETS", Inputs: map[string]any{"extra": true}},
		{Type: "UPCOMING_REMINDERS"},
		{Type: "SECRET_ACCESS_LOG", Inputs: map[string]any{"fromDate": "2024-03-01"}},
		{Type: "UPCOMING_ROTATIONS", Inputs: map[string]any{"daysAhead": float64(30)}},
	}, models.ProjectTypes, now)
	if err != nil {
		t.Fatal(err)
	}
	want := []models.Config{
		{Type: models.TypeStaleSecrets, Inputs: map[string]any{"staleDays": 90}},
		{Type: models.TypeDuplicateSecrets, Inputs: map[string]any{}},
		{Type: models.TypeUpcomingReminders, Inputs: map[string]any{}},
		{Type: models.TypeSecretAccessLog, Inputs: map[string]any{"fromDate": "2024-03-01T00:00:00.000Z", "toDate": "2024-03-31T12:00:00.000Z"}},
		{Type: models.TypeUpcomingRotations, Inputs: map[string]any{"daysAhead": 30}},
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %+v\nwant %+v", got, want)
	}
}

func TestParseConfigs_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		config  models.RequestedConfig
		allowed []models.Type
		message string
	}{
		{"org type on a project", models.RequestedConfig{Type: "ORG_USAGE_SUMMARY"}, models.ProjectTypes,
			"Invalid discriminator value. Expected 'STALE_SECRETS' | 'DUPLICATE_SECRETS' | 'SECRET_VALIDATION_COMPLIANCE' | 'UPCOMING_ROTATIONS' | 'FAILED_ROTATIONS' | 'UPCOMING_REMINDERS' | 'SECRET_ACCESS_LOG'"},
		{"days too large", models.RequestedConfig{Type: "STALE_SECRETS", Inputs: map[string]any{"staleDays": float64(4000)}}, models.ProjectTypes,
			"Number must be less than or equal to 3650"},
		{"fractional days", models.RequestedConfig{Type: "UPCOMING_ROTATIONS", Inputs: map[string]any{"daysAhead": 1.5}}, models.ProjectTypes,
			"Expected integer, received float"},
		{"bad date", models.RequestedConfig{Type: "SECRET_ACCESS_LOG", Inputs: map[string]any{"toDate": "yesterday"}}, models.ProjectTypes,
			"Invalid date"},
	}
	for _, tc := range cases {
		_, err := models.ParseConfigs([]models.RequestedConfig{tc.config}, tc.allowed, now)
		var inputErr *models.InputError
		if !errors.As(err, &inputErr) || inputErr.Message != tc.message {
			t.Errorf("%s: err = %v, want %q", tc.name, err, tc.message)
		}
	}
}

func TestCheckBatch_RefusesRepeatedType(t *testing.T) {
	err := models.CheckBatch([]models.Config{{Type: models.TypeStaleSecrets}, {Type: models.TypeStaleSecrets}})
	if err == nil || err.Error() != "Each report type can only be requested once per batch: STALE_SECRETS" {
		t.Fatalf("err = %v", err)
	}
}

func TestNormalizeRecipients(t *testing.T) {
	got := models.NormalizeRecipients([]string{" A@Example.com", "a@example.com", "b@example.com"})
	if !reflect.DeepEqual(got, []string{"a@example.com", "b@example.com"}) {
		t.Fatalf("got %v", got)
	}
}

func TestRequiringClickHouse(t *testing.T) {
	got := models.RequiringClickHouse([]models.Config{{Type: models.TypeOrgUsageSummary}, {Type: models.TypeOrgAuthMethods}, {Type: models.TypeOrgSecretAccessVolume}})
	if got != "'Auth Methods (Past 7 Days)', 'Secret Access Volume (Past 7 Days)'" {
		t.Fatalf("got %q", got)
	}
}
