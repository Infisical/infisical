package service_test

import (
	"errors"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
)

func wantStatus(t *testing.T, err error, status int, message string) {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("error = %v, want an API error with status %d", err, status)
	}
	if apiErr.Status != status || (message != "" && apiErr.Message != message) {
		t.Fatalf("error = %d %q, want %d %q", apiErr.Status, apiErr.Message, status, message)
	}
}

// addIdentity stores an identity of another owner next to the harness's own.
func (th *identitiesHarness) addIdentity(t *testing.T, in models.NewIdentityInput) *models.Identity {
	t.Helper()
	identity, err := models.NewIdentity(in, th.now)
	if err != nil {
		t.Fatalf("NewIdentity: %v", err)
	}
	if err := th.identities.Insert(t.Context(), identity); err != nil {
		t.Fatalf("Insert: %v", err)
	}
	return identity
}

func (th *identitiesHarness) ownedCount(t *testing.T) int {
	t.Helper()
	_, total, err := th.svc.ListOwned(t.Context(), th.actor, service.ListOwnedInput{})
	if err != nil {
		t.Fatalf("ListOwned: %v", err)
	}
	return total
}

func TestIdentitiesCreateOwned(t *testing.T) {
	t.Run("creates the identity in the actor's org with no access and its metadata", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		created, err := th.svc.CreateOwned(t.Context(), th.actor, service.CreateOwnedInput{
			Name: "deployer", HasDeleteProtection: true, Metadata: []service.MetadataEntry{{Key: "team", Value: "infra"}},
		})
		if err != nil {
			t.Fatalf("CreateOwned: %v", err)
		}
		identity := created.Identity
		if identity.OrgID() != th.orgID || identity.IsProjectManaged() || !identity.HasDeleteProtection() || identity.IsDisabled() {
			t.Errorf("created identity = %+v", identity.Record())
		}
		if th.writes.members[identity.ID()] != "no-access" {
			t.Errorf("org role = %q, want no-access", th.writes.members[identity.ID()])
		}
		if len(created.Metadata) != 1 || created.Metadata[0].Key != "team" {
			t.Errorf("metadata = %+v", created.Metadata)
		}
		if th.writes.synced != 1 {
			t.Errorf("seat syncs = %d, want 1", th.writes.synced)
		}
	})

	for name, arrange := range map[string]func(th *identitiesHarness){
		"without permission":         func(th *identitiesHarness) { th.access.denied = true },
		"when the plan has no seats": func(th *identitiesHarness) { th.writes.full = true },
	} {
		t.Run("refuses "+name+" and stores nothing", func(t *testing.T) {
			th := newIdentitiesHarness(t)
			before := th.ownedCount(t)
			arrange(th)
			if _, err := th.svc.CreateOwned(t.Context(), th.actor, service.CreateOwnedInput{Name: "deployer"}); err == nil {
				t.Fatal("CreateOwned succeeded")
			}
			th.access.denied = false
			if got := th.ownedCount(t); got != before || len(th.writes.members) != 0 || th.writes.synced != 0 {
				t.Errorf("identities = %d (was %d), members = %v, syncs = %d", got, before, th.writes.members, th.writes.synced)
			}
		})
	}
}

func TestIdentitiesUpdateOwned(t *testing.T) {
	t.Run("renames, sets delete protection and replaces metadata", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		name, protect := "renamed", true
		updated, err := th.svc.UpdateOwned(t.Context(), th.actor, th.identity.ID(), service.UpdateOwnedInput{
			Name: &name, HasDeleteProtection: &protect, Metadata: []service.MetadataEntry{},
		})
		if err != nil {
			t.Fatalf("UpdateOwned: %v", err)
		}
		if updated.Identity.Name() != "renamed" || !updated.Identity.HasDeleteProtection() || len(updated.Metadata) != 0 {
			t.Errorf("updated = %+v, metadata %+v", updated.Identity.Record(), updated.Metadata)
		}
		if _, replaced := th.writes.metadata[th.identity.ID()]; !replaced {
			t.Error("an empty metadata list did not clear the stored entries")
		}
	})

	t.Run("turns delete protection off without a name", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		on, off := true, false
		if _, err := th.svc.UpdateOwned(t.Context(), th.actor, th.identity.ID(), service.UpdateOwnedInput{HasDeleteProtection: &on}); err != nil {
			t.Fatalf("UpdateOwned(on): %v", err)
		}
		updated, err := th.svc.UpdateOwned(t.Context(), th.actor, th.identity.ID(), service.UpdateOwnedInput{HasDeleteProtection: &off})
		if err != nil || updated.Identity.HasDeleteProtection() {
			t.Fatalf("UpdateOwned(off) = %v, protection still on", err)
		}
		if _, touched := th.writes.metadata[th.identity.ID()]; touched {
			t.Error("metadata was replaced though none was sent")
		}
	})

	t.Run("answers not found for identities the org does not own", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		projectID := uuid.NewString()
		foreign := th.addIdentity(t, models.NewIdentityInput{Name: "foreign", OrgID: uuid.NewString()})
		managed := th.addIdentity(t, models.NewIdentityInput{Name: "managed", OrgID: th.orgID, ProjectID: &projectID})
		name := "taken-over"
		for _, id := range []string{foreign.ID(), managed.ID(), uuid.NewString()} {
			_, err := th.svc.UpdateOwned(t.Context(), th.actor, id, service.UpdateOwnedInput{Name: &name})
			wantStatus(t, err, http.StatusNotFound, "Identity with id "+id+" not found")
		}
		for _, identity := range []*models.Identity{foreign, managed} {
			stored, _ := th.identities.FindByID(t.Context(), identity.ID())
			if stored.Name() != identity.Name() {
				t.Errorf("%s was renamed to %q", identity.Name(), stored.Name())
			}
		}
	})

	t.Run("checks permission before looking the identity up", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		th.access.denied = true
		name := "renamed"
		_, err := th.svc.UpdateOwned(t.Context(), th.actor, uuid.NewString(), service.UpdateOwnedInput{Name: &name})
		wantStatus(t, err, http.StatusForbidden, "")
	})

	t.Run("refuses a non-admin editing an instance admin identity", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		th.access.adminIDs[th.identity.ID()] = true
		name := "renamed"
		if _, err := th.svc.UpdateOwned(t.Context(), th.actor, th.identity.ID(), service.UpdateOwnedInput{Name: &name}); err == nil {
			t.Fatal("UpdateOwned succeeded")
		}
		stored, _ := th.identities.FindByID(t.Context(), th.identity.ID())
		if stored.Name() == "renamed" {
			t.Error("the identity was renamed")
		}
	})
}

func TestIdentitiesDeleteOwned(t *testing.T) {
	t.Run("deletes the identity, its alerts and refuses its tokens", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		deleted, err := th.svc.DeleteOwned(t.Context(), th.actor, th.identity.ID())
		if err != nil || deleted.ID() != th.identity.ID() {
			t.Fatalf("DeleteOwned = %v, %v", deleted, err)
		}
		if stored, _ := th.identities.FindByID(t.Context(), th.identity.ID()); stored != nil {
			t.Error("the identity is still stored")
		}
		if th.revocations.Count() != 1 || len(th.writes.alertsDeleted) != 1 || th.writes.synced != 1 {
			t.Errorf("markers = %d, alerts = %v, syncs = %d", th.revocations.Count(), th.writes.alertsDeleted, th.writes.synced)
		}
	})

	t.Run("refuses a delete-protected identity with the organization route's wording", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		on := true
		if _, err := th.svc.UpdateOwned(t.Context(), th.actor, th.identity.ID(), service.UpdateOwnedInput{HasDeleteProtection: &on}); err != nil {
			t.Fatalf("UpdateOwned: %v", err)
		}
		_, err := th.svc.DeleteOwned(t.Context(), th.actor, th.identity.ID())
		wantStatus(t, err, http.StatusBadRequest, "Cannot delete identity while delete protection is enabled")
		th.assertUnchanged(t, false, 0)
	})

	t.Run("refuses a more privileged identity before looking it up", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		th.access.outranked = true
		_, err := th.svc.DeleteOwned(t.Context(), th.actor, th.identity.ID())
		wantStatus(t, err, http.StatusForbidden, "Failed to remove a more privileged identity from the organization")
		th.assertUnchanged(t, false, 0)
	})

	t.Run("answers not found for a project's identity and keeps it", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		projectID := uuid.NewString()
		managed := th.addIdentity(t, models.NewIdentityInput{Name: "managed", OrgID: th.orgID, ProjectID: &projectID})
		_, err := th.svc.DeleteOwned(t.Context(), th.actor, managed.ID())
		wantStatus(t, err, http.StatusNotFound, "Identity with id "+managed.ID()+" not found")
		if stored, _ := th.identities.FindByID(t.Context(), managed.ID()); stored == nil || th.revocations.Count() != 0 {
			t.Error("the project's identity was deleted or its tokens refused")
		}
	})
}

func TestIdentitiesReadOwned(t *testing.T) {
	t.Run("get returns auth methods and metadata", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		th.writes.metadata[th.identity.ID()] = []service.MetadataEntry{{Key: "team", Value: "infra"}}
		th.identities.ReportAuthMethod(auth.IdentityAuthMethodUniversal, func(string) bool { return true })
		found, err := th.svc.GetOwned(t.Context(), th.actor, th.identity.ID())
		if err != nil {
			t.Fatalf("GetOwned: %v", err)
		}
		if len(found.AuthMethods) != 1 || len(found.Metadata) != 1 || found.Metadata[0].Value != "infra" {
			t.Errorf("auth methods = %v, metadata = %+v", found.AuthMethods, found.Metadata)
		}
	})

	t.Run("get answers not found outside the org and forbidden without permission", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		foreign := th.addIdentity(t, models.NewIdentityInput{Name: "foreign", OrgID: uuid.NewString()})
		_, err := th.svc.GetOwned(t.Context(), th.actor, foreign.ID())
		wantStatus(t, err, http.StatusNotFound, "Identity with id "+foreign.ID()+" not found")
		th.access.denied = true
		_, err = th.svc.GetOwned(t.Context(), th.actor, foreign.ID())
		wantStatus(t, err, http.StatusForbidden, "")
	})

	t.Run("list pages the org's own identities and leaves out projects' and other orgs'", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		projectID := uuid.NewString()
		th.addIdentity(t, models.NewIdentityInput{Name: "deploy-api", OrgID: th.orgID})
		th.addIdentity(t, models.NewIdentityInput{Name: "deploy-managed", OrgID: th.orgID, ProjectID: &projectID})
		th.addIdentity(t, models.NewIdentityInput{Name: "deploy-foreign", OrgID: uuid.NewString()})
		found, total, err := th.svc.ListOwned(t.Context(), th.actor, service.ListOwnedInput{Search: "deploy", Limit: 20})
		if err != nil || total != 1 || len(found) != 1 || found[0].Identity.Name() != "deploy-api" {
			t.Fatalf("ListOwned = %d of %d, %v", len(found), total, err)
		}
		if found[0].Metadata == nil {
			t.Error("metadata is nil, want an empty list")
		}
		th.access.denied = true
		_, _, err = th.svc.ListOwned(t.Context(), th.actor, service.ListOwnedInput{})
		wantStatus(t, err, http.StatusForbidden, "")
	})
}
