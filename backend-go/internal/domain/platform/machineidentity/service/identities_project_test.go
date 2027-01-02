package service_test

import (
	"context"
	"net/http"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
)

// fakeProjectIdentityAccess grants every identity action in the project unless told otherwise.
type fakeProjectIdentityAccess struct {
	// unreadable identities are hidden from the actor by a condition on the read rule.
	unreadable []string
	denied     bool
	outranked  bool
	locked     []string
}

func (f *fakeProjectIdentityAccess) Permission(context.Context, *auth.Identity, string) (*casl.Ability, error) {
	if f.denied {
		return casl.MustAbility(nil), nil
	}
	rules := []casl.Rule{{Action: casl.StringList{"read", "create", "edit", "delete"}, Subject: casl.StringList{"identity"}}}
	for _, id := range f.unreadable {
		rules = append(rules, casl.Rule{
			Action: casl.StringList{"read"}, Subject: casl.StringList{"identity"}, Inverted: true, Conditions: map[string]any{"identityId": id},
		})
	}
	return casl.MustAbility(rules), nil
}

func (f *fakeProjectIdentityAccess) AssertOutranks(_ context.Context, _ *auth.Identity, _, _ string, _ service.IdentityAction, message string) error {
	if f.outranked {
		return errutil.Forbidden("%s", message)
	}
	return nil
}

func (f *fakeProjectIdentityAccess) ListLockedAuthMethods(context.Context, string) ([]string, error) {
	return f.locked, nil
}

// addManaged stores an identity the project manages in the actor's org.
func (th *identitiesHarness) addManaged(t *testing.T, projectID, name string) *models.Identity {
	t.Helper()
	return th.addIdentity(t, models.NewIdentityInput{Name: name, OrgID: th.orgID, ProjectID: &projectID})
}

func (th *identitiesHarness) stored(t *testing.T, id string) *models.Identity {
	t.Helper()
	identity, err := th.identities.FindByID(t.Context(), id)
	if err != nil || identity == nil {
		t.Fatalf("FindByID: %v, %v", identity, err)
	}
	return identity
}

func TestIdentitiesUpdateManaged(t *testing.T) {
	projectID := uuid.NewString()
	rename := "renamed"

	t.Run("renames the identity and replaces its metadata", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		identity := th.addManaged(t, projectID, "runner")
		updated, err := th.svc.UpdateManaged(t.Context(), th.actor, projectID, identity.ID(), service.UpdateOwnedInput{
			Name: &rename, Metadata: []service.MetadataEntry{{Key: "team", Value: "infra"}},
		})
		if err != nil {
			t.Fatalf("UpdateManaged: %v", err)
		}
		if updated.Identity.Name() != rename || len(updated.Metadata) != 1 {
			t.Errorf("updated = %+v %+v", updated.Identity.Record(), updated.Metadata)
		}
	})

	t.Run("refuses an identity of another project, an org identity, and a denied actor, changing nothing", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		elsewhere := th.addManaged(t, uuid.NewString(), "elsewhere")
		_, err := th.svc.UpdateManaged(t.Context(), th.actor, projectID, elsewhere.ID(), service.UpdateOwnedInput{Name: &rename})
		wantStatus(t, err, http.StatusNotFound, "Identity with id "+elsewhere.ID()+" not found")
		_, err = th.svc.UpdateManaged(t.Context(), th.actor, projectID, th.identity.ID(), service.UpdateOwnedInput{Name: &rename})
		wantStatus(t, err, http.StatusNotFound, "")

		mine := th.addManaged(t, projectID, "mine")
		th.project.denied = true
		_, err = th.svc.UpdateManaged(t.Context(), th.actor, projectID, mine.ID(), service.UpdateOwnedInput{Name: &rename})
		wantStatus(t, err, http.StatusForbidden, "")
		// Permission is checked before the lookup, so a missing identity is also a 403.
		_, err = th.svc.UpdateManaged(t.Context(), th.actor, projectID, uuid.NewString(), service.UpdateOwnedInput{Name: &rename})
		wantStatus(t, err, http.StatusForbidden, "")

		for _, id := range []string{elsewhere.ID(), th.identity.ID(), mine.ID()} {
			if th.stored(t, id).Name() == rename {
				t.Errorf("identity %s was renamed", id)
			}
		}
	})
}

func TestIdentitiesSetManagedDisabled(t *testing.T) {
	projectID := uuid.NewString()

	t.Run("disables the identity and marks its tokens revoked", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		identity := th.addManaged(t, projectID, "runner")
		disabled, err := th.svc.SetManagedDisabled(t.Context(), th.actor, projectID, identity.ID(), true)
		if err != nil {
			t.Fatalf("SetManagedDisabled: %v", err)
		}
		if !disabled.IsDisabled() || th.revocations.Count() != 1 {
			t.Errorf("disabled = %v, markers = %d", disabled.IsDisabled(), th.revocations.Count())
		}
	})

	for name, arrange := range map[string]func(th *identitiesHarness, identity *models.Identity) int{
		"a denied actor": func(th *identitiesHarness, _ *models.Identity) int {
			th.project.denied = true
			return http.StatusForbidden
		},
		"a more privileged identity": func(th *identitiesHarness, _ *models.Identity) int {
			th.project.outranked = true
			return http.StatusForbidden
		},
		"the identity itself": func(th *identitiesHarness, identity *models.Identity) int {
			th.actor = &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.MustParse(identity.ID()), OrgID: th.actor.OrgID}
			return http.StatusBadRequest
		},
		"an instance admin identity": func(th *identitiesHarness, identity *models.Identity) int {
			th.access.adminIDs[identity.ID()] = true
			return http.StatusForbidden
		},
	} {
		t.Run("refuses "+name+" and leaves the identity enabled", func(t *testing.T) {
			th := newIdentitiesHarness(t)
			identity := th.addManaged(t, projectID, "runner")
			status := arrange(th, identity)
			_, err := th.svc.SetManagedDisabled(t.Context(), th.actor, projectID, identity.ID(), true)
			wantStatus(t, err, status, "")
			if th.stored(t, identity.ID()).IsDisabled() || th.revocations.Count() != 0 {
				t.Error("the identity was disabled")
			}
		})
	}
}

func TestIdentitiesGetManaged(t *testing.T) {
	projectID := uuid.NewString()
	th := newIdentitiesHarness(t)
	identity := th.addManaged(t, projectID, "runner")
	th.project.locked = []string{"universal-auth"}

	found, err := th.svc.GetManaged(t.Context(), th.actor, projectID, identity.ID())
	if err != nil {
		t.Fatalf("GetManaged: %v", err)
	}
	if found.Identity.ID() != identity.ID() || len(found.LockedAuthMethods) != 1 {
		t.Errorf("found = %+v", found)
	}

	_, err = th.svc.GetManaged(t.Context(), th.actor, uuid.NewString(), identity.ID())
	wantStatus(t, err, http.StatusNotFound, "Identity with id "+identity.ID()+" not found")
	th.project.unreadable = []string{identity.ID()}
	_, err = th.svc.GetManaged(t.Context(), th.actor, projectID, identity.ID())
	wantStatus(t, err, http.StatusForbidden, "")
}

func TestIdentitiesListManaged(t *testing.T) {
	projectID := uuid.NewString()
	th := newIdentitiesHarness(t)
	visible := th.addManaged(t, projectID, "visible")
	hidden := th.addManaged(t, projectID, "hidden")
	th.addManaged(t, uuid.NewString(), "elsewhere")
	th.project.unreadable = []string{hidden.ID()}

	found, total, err := th.svc.ListManaged(t.Context(), th.actor, projectID, service.ListOwnedInput{Limit: 20})
	if err != nil {
		t.Fatalf("ListManaged: %v", err)
	}
	// The total counts the hidden identity; the page leaves it out.
	if total != 2 || len(found) != 1 || found[0].Identity.ID() != visible.ID() {
		t.Errorf("total = %d, page = %d identities", total, len(found))
	}

	th.project.denied = true
	_, _, err = th.svc.ListManaged(t.Context(), th.actor, projectID, service.ListOwnedInput{Limit: 20})
	wantStatus(t, err, http.StatusForbidden, "")
}

func TestIdentitiesCreateAndDeleteManagedAreNotPorted(t *testing.T) {
	projectID := uuid.NewString()
	th := newIdentitiesHarness(t)
	identity := th.addManaged(t, projectID, "runner")

	wantStatus(t, th.svc.CreateManaged(t.Context(), th.actor, projectID), http.StatusNotImplemented, "")
	wantStatus(t, th.svc.DeleteManaged(t.Context(), th.actor, projectID, identity.ID()), http.StatusNotImplemented, "")
	th.stored(t, identity.ID())

	th.project.outranked = true
	err := th.svc.DeleteManaged(t.Context(), th.actor, projectID, identity.ID())
	wantStatus(t, err, http.StatusForbidden, "Failed to remove a more privileged identity from the project")
	th.project.denied = true
	wantStatus(t, th.svc.CreateManaged(t.Context(), th.actor, projectID), http.StatusForbidden, "")
}
