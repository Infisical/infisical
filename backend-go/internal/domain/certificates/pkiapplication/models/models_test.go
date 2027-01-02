package models_test

import (
	"slices"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/pkiapplication/models"
	"github.com/infisical/api/internal/platform/permission/casl"
)

func TestValidateName(t *testing.T) {
	for name, ok := range map[string]bool{"web-app": true, "a": true, "": false, "Web": false, "a_b": false, "-a": false} {
		if err := models.ValidateName(name, "name"); (err == nil) != ok {
			t.Errorf("%q: %v", name, err)
		}
	}
}

func TestCheckProfileNotFilteredBySyncs(t *testing.T) {
	profile := uuid.New()
	if err := models.CheckProfileNotFilteredBySyncs(profile, []models.CertificateSync{{Name: "other", ProfileIDs: []string{uuid.NewString()}}}); err != nil {
		t.Fatal(err)
	}
	err := models.CheckProfileNotFilteredBySyncs(profile, []models.CertificateSync{{Name: "only", ProfileIDs: []string{profile.String()}}})
	if err == nil || err.Error() != "Cannot detach this certificate profile while 1 certificate sync selects certificates by it (only). Remove the certificate profile filter from that sync first." {
		t.Fatalf("got %v", err)
	}
}

func TestOnlyResourceCleanup(t *testing.T) {
	deleted, live, gone := uuid.NewString(), uuid.NewString(), uuid.NewString()
	alerts := []models.Alert{
		{ID: "only", Condition: map[string]any{"applicationIds": []any{deleted}}},
		{ID: "with-live", Condition: map[string]any{"applicationIds": []any{deleted, live}}},
		{ID: "with-gone", Condition: map[string]any{"applicationIds": []any{deleted, gone}}},
		{ID: "unrelated", Condition: map[string]any{"applicationIds": []any{live}}},
		{ID: "unfiltered", Condition: nil},
	}
	cleanup := models.NewOnlyResourceCleanup(alerts, "applicationIds", deleted)
	if others := cleanup.OtherIDs(); len(others) != 2 {
		t.Fatalf("other ids: %v", others)
	}
	got := cleanup.AlertIDs([]string{live})
	if !slices.Equal(got, []string{"only", "with-gone"}) {
		t.Fatalf("alert ids: %v", got)
	}
}

func TestSyncAlertCleanup(t *testing.T) {
	app, otherApp, sync, otherSync := uuid.NewString(), uuid.NewString(), uuid.NewString(), uuid.NewString()
	alerts := []models.Alert{
		{ID: "app-only", Condition: map[string]any{"applicationIds": []any{app}}},
		{ID: "app-and-other", Condition: map[string]any{"applicationIds": []any{app, otherApp}}},
		{ID: "sync-only", Condition: map[string]any{"syncIds": []any{sync}}},
		{ID: "mismatch", Condition: map[string]any{"applicationIds": []any{app, otherApp}, "syncIds": []any{otherSync}}},
	}
	cleanup := models.NewSyncAlertCleanup(alerts, []string{app}, []string{sync})
	apps, syncs := cleanup.CandidateIDs()
	if !slices.Equal(apps, []string{otherApp}) || !slices.Equal(syncs, []string{otherSync}) {
		t.Fatalf("candidates: %v %v", apps, syncs)
	}
	elsewhere := uuid.NewString()
	got := cleanup.AlertIDs([]string{otherApp}, []models.SyncRef{{ID: otherSync, ApplicationID: &elsewhere}})
	if !slices.Equal(got, []string{"app-only", "sync-only", "mismatch"}) {
		t.Fatalf("alert ids: %v", got)
	}
}

func can(rules []casl.Rule, action, subject string) bool {
	return casl.MustAbility(rules).Can(action, subject, nil)
}

func TestNewPermission(t *testing.T) {
	member := models.Grants{Memberships: []models.Membership{{ID: uuid.New()}}, ActiveRoles: []models.HeldRole{{Slug: models.RoleOperator}}}
	t.Run("roles merge and a project admin gets the admin rules on top", func(t *testing.T) {
		p, err := models.NewPermission(models.PermissionInput{Grants: member, IsProjectAdmin: true, IsProjectMember: true})
		if err != nil || !can(p.Rules, "manage-profiles", models.SubApplication) || can(p.Rules, "delete", models.SubApplication) {
			t.Fatalf("%+v %v", p, err)
		}
	})
	t.Run("an expired-only project admin with no role is refused", func(t *testing.T) {
		if _, err := models.NewPermission(models.PermissionInput{IsProjectAdmin: true}); err == nil {
			t.Fatal("allowed")
		}
	})
	t.Run("a delegated token with no scopes keeps nothing", func(t *testing.T) {
		p, err := models.NewPermission(models.PermissionInput{Grants: member, Delegated: true, OAuthScopes: []string{}})
		if err != nil || can(p.Rules, "read", models.SubApplication) {
			t.Fatalf("%+v %v", p, err)
		}
	})
}
