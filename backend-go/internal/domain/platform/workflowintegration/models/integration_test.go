package models_test

import (
	"errors"
	"fmt"
	"net/http"
	"reflect"
	"testing"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/models"
	"github.com/infisical/api/internal/platform/errutil"
)

func assertProviderError(t *testing.T, err error, integrationID, actual, expected string) {
	t.Helper()
	var appErr *errutil.Error
	want := fmt.Sprintf("Workflow integration with ID '%s' is a %s integration, not a %s integration", integrationID, actual, expected)
	if !errors.As(err, &appErr) || appErr.Status != http.StatusBadRequest || appErr.Name != "BadRequest" || appErr.Message != want {
		t.Fatalf("provider error = %#v, want BadRequest: %s", err, want)
	}
}

func TestNewSlack_StartsInstalled(t *testing.T) {
	integration := models.NewSlack("org-1", "alerts", nil, models.SlackInstallation{})
	if integration.Status() != models.StatusInstalled || !integration.IsInstalled() {
		t.Fatalf("Slack integration status = %q, want installed", integration.Status())
	}
}

func TestNewMicrosoftTeams_StartsPending(t *testing.T) {
	integration := models.NewMicrosoftTeams("org-1", "alerts", nil, "tenant-1")
	if integration.Status() != models.StatusPending || integration.IsInstalled() {
		t.Fatalf("Teams integration status = %q, want pending and not installed", integration.Status())
	}
}

func TestRename_ChangesOnlyProvidedFields(t *testing.T) {
	t.Run("slug only", func(t *testing.T) {
		integration := models.NewSlack("org-1", "alerts", new("old"), models.SlackInstallation{})
		integration.Rename(new("ops"), nil)
		integration.Rename(nil, nil)
		if description := integration.Description(); integration.Slug() != "ops" || description == nil || *description != "old" {
			t.Fatalf("expected new slug and original description, got %+v", integration.Record())
		}
	})
	t.Run("description only", func(t *testing.T) {
		integration := models.NewSlack("org-1", "alerts", new("old"), models.SlackInstallation{})
		integration.Rename(nil, new("new"))
		if description := integration.Description(); integration.Slug() != "alerts" || description == nil || *description != "new" {
			t.Fatalf("expected original slug and new description, got %+v", integration.Record())
		}
	})
}

func TestAssertProvider_RejectsOtherProvider(t *testing.T) {
	integration := models.NewSlack("org-1", "alerts", nil, models.SlackInstallation{})
	assertProviderError(t, integration.AssertProvider(models.ProviderMicrosoftTeams), integration.ID(), "Slack", "Microsoft Teams")
}

func TestAssertProvider_AcceptsOwnProvider(t *testing.T) {
	integration := models.NewMicrosoftTeams("org-1", "alerts", nil, "tenant-1")
	if err := integration.AssertProvider(models.ProviderMicrosoftTeams); err != nil {
		t.Fatal(err)
	}
}

func TestBelongsTo_MatchesOrganizationAndOptionalProvider(t *testing.T) {
	integration := models.NewSlack("org-1", "alerts", nil, models.SlackInstallation{})
	for _, tc := range []struct {
		name     string
		orgID    string
		provider models.Provider
		want     bool
	}{
		{"same organization", "org-1", "", true},
		{"same organization and provider", "org-1", models.ProviderSlack, true},
		{"other organization", "org-2", "", false},
		{"other provider", "org-1", models.ProviderMicrosoftTeams, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := integration.BelongsTo(tc.orgID, tc.provider); got != tc.want {
				t.Errorf("BelongsTo(%q, %q) = %t, want %t", tc.orgID, tc.provider, got, tc.want)
			}
		})
	}
}

func TestMicrosoftTeamsInstallation_RejectsSlackIntegration(t *testing.T) {
	integration := models.NewSlack("org-1", "alerts", nil, models.SlackInstallation{})
	_, err := integration.MicrosoftTeamsInstallation()
	assertProviderError(t, err, integration.ID(), "Slack", "Microsoft Teams")
}

func TestSlackInstallation_RejectsMicrosoftTeamsIntegration(t *testing.T) {
	integration := models.NewMicrosoftTeams("org-1", "alerts", nil, "tenant-1")
	_, err := integration.SlackInstallation()
	assertProviderError(t, err, integration.ID(), "Microsoft Teams", "Slack")
}

func TestReinstallSlack_ReplacesInstallationAndKeepsIdentity(t *testing.T) {
	integration := models.NewSlack("org-1", "alerts", nil, models.SlackInstallation{TeamID: "T-old"})
	id, orgID := integration.ID(), integration.OrgID()
	if err := integration.ReinstallSlack(models.SlackInstallation{TeamID: "T-new"}); err != nil {
		t.Fatal(err)
	}
	installation, err := integration.SlackInstallation()
	if err != nil {
		t.Fatal(err)
	}
	if installation.TeamID != "T-new" || integration.ID() != id || integration.OrgID() != orgID || integration.Slug() != "alerts" {
		t.Errorf("expected new installation and original ID, org and slug, got %+v", integration.Record())
	}
}

func TestReinstallSlack_KeepsCommandsOnlyInSameWorkspace(t *testing.T) {
	for _, tc := range []struct {
		name   string
		teamID string
		want   bool
	}{
		{"same workspace", "T1", true},
		{"other workspace", "T2", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			integration := models.NewSlack("org-1", "alerts", nil, models.SlackInstallation{
				TeamID: "T1", SlashCommandsEnabled: true,
			})
			if err := integration.ReinstallSlack(models.SlackInstallation{TeamID: tc.teamID}); err != nil {
				t.Fatal(err)
			}
			installation, err := integration.SlackInstallation()
			if err != nil {
				t.Fatal(err)
			}
			if installation.SlashCommandsEnabled != tc.want {
				t.Errorf("SlashCommandsEnabled = %t, want %t", installation.SlashCommandsEnabled, tc.want)
			}
		})
	}
}

func TestReinstallSlack_RejectsTeamsWithoutChangingIt(t *testing.T) {
	integration := models.NewMicrosoftTeams("org-1", "alerts", nil, "tenant-1")
	before := integration.Record()
	err := integration.ReinstallSlack(models.SlackInstallation{TeamID: "T1"})
	assertProviderError(t, err, integration.ID(), "Microsoft Teams", "Slack")
	if after := integration.Record(); !reflect.DeepEqual(after, before) {
		t.Errorf("record changed: got %+v, want %+v", after, before)
	}
}

func TestRestore_RoundTripsBothProviders(t *testing.T) {
	slack := models.NewSlack("org-1", "alerts", new("alerts channel"), models.SlackInstallation{
		TeamID: "T1", TeamName: "workspace", BotScopes: []string{"chat:write"},
	})
	teams := models.NewMicrosoftTeams("org-1", "alerts", nil, "tenant-1")
	teams.MarkInstalled()
	for _, integration := range []*models.WorkflowIntegration{slack, teams} {
		t.Run(string(integration.Provider()), func(t *testing.T) {
			want := integration.Record()
			restored := models.Restore(want)
			if got := restored.Record(); !reflect.DeepEqual(got, want) {
				t.Errorf("restored record = %+v, want %+v", got, want)
			}
			if !restored.IsInstalled() {
				t.Error("restored integration is not installed")
			}
		})
	}
}
