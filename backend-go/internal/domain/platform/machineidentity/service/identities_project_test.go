package service_test

import (
	"context"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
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

type fakeProjectMembers struct {
	projectType  string
	outranked    bool
	lastAdmin    bool
	customRoles  map[string]string
	projectRoles map[string][]service.ProjectRoleGrant
	granted      []string
}

func (f *fakeProjectMembers) ProjectType(context.Context, string) (string, error) {
	return f.projectType, nil
}

func (f *fakeProjectMembers) AssertCanGrantRoles(_ context.Context, _ *auth.Identity, _ string, slugs []string, message string) error {
	if f.outranked {
		return errutil.Forbidden("%s", message)
	}
	f.granted = append(f.granted, slugs...)
	return nil
}

func (f *fakeProjectMembers) ResolveCustomRoles(_ context.Context, _ string, slugs []string) (map[string]string, error) {
	ids := map[string]string{}
	for _, slug := range slugs {
		if id, ok := f.customRoles[slug]; ok {
			ids[slug] = id
		}
	}
	return ids, nil
}

func (f *fakeProjectMembers) AddProjectMemberIn(_ context.Context, _ *pgtx.Tx, _, _, identityID string, roles []service.ProjectRoleGrant) error {
	f.projectRoles[identityID] = roles
	return nil
}

func (f *fakeProjectMembers) AssertKeepsAdminIn(_ context.Context, _ *pgtx.Tx, _, _, refusal string) error {
	if f.lastAdmin {
		return errutil.BadRequest("%s", refusal)
	}
	return nil
}

func TestIdentitiesCreateManaged(t *testing.T) {
	projectID := uuid.NewString()
	th := newIdentitiesHarness(t)
	th.writes.rbac = true
	start := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)

	created, err := th.svc.CreateManaged(t.Context(), th.actor, projectID, service.CreateProjectIdentityInput{
		Name: "runner", HasDeleteProtection: true, Metadata: []service.MetadataEntry{{Key: "team", Value: "infra"}},
		Roles: []service.ProjectRoleRequest{
			{Role: "deployer"},
			{Role: "admin", IsTemporary: true, TemporaryMode: "relative", TemporaryRange: "1h", TemporaryAccessStartTime: &start},
		},
	})
	if err != nil {
		t.Fatalf("CreateManaged: %v", err)
	}
	if p := created.Identity.ProjectID(); p == nil || *p != projectID || !created.Identity.HasDeleteProtection() || len(created.Metadata) != 1 {
		t.Errorf("created = %+v", created)
	}
	if th.writes.members[created.Identity.ID()] != "no-access" {
		t.Errorf("org role = %q, want no-access", th.writes.members[created.Identity.ID()])
	}
	roles := th.members.projectRoles[created.Identity.ID()]
	if len(roles) != 2 || roles[0].CustomRoleID == nil || roles[1].Temporary == nil || !roles[1].Temporary.EndsAt.Equal(start.Add(time.Hour)) {
		t.Errorf("project roles = %+v", roles)
	}
	if th.writes.synced != 1 {
		t.Errorf("seat syncs = %d, want 1", th.writes.synced)
	}
}

func TestIdentitiesCreateManagedDefaultRole(t *testing.T) {
	for projectType, want := range map[string]string{"secret-manager": "no-access", "cert-manager": "member", "pam": "member", "agent-vault": "member"} {
		th := newIdentitiesHarness(t)
		th.members.projectType = projectType
		created, err := th.svc.CreateManaged(t.Context(), th.actor, uuid.NewString(), service.CreateProjectIdentityInput{Name: "runner"})
		if err != nil {
			t.Fatalf("%s: CreateManaged: %v", projectType, err)
		}
		if roles := th.members.projectRoles[created.Identity.ID()]; len(roles) != 1 || roles[0].Role != want {
			t.Errorf("%s: roles = %+v, want %s", projectType, roles, want)
		}
	}
}

func TestIdentitiesCreateManagedRejections(t *testing.T) {
	start := time.Date(2030, 1, 1, 0, 0, 0, 0, time.UTC)
	tests := []struct {
		name    string
		setup   func(th *identitiesHarness)
		roles   []service.ProjectRoleRequest
		status  int
		message string
	}{
		{"denied", func(th *identitiesHarness) { th.project.denied = true }, nil, http.StatusForbidden, ""},
		{"seat limit", func(th *identitiesHarness) { th.writes.full = true }, nil, http.StatusBadRequest, ""},
		{"only temporary", nil, []service.ProjectRoleRequest{{Role: "admin", IsTemporary: true, TemporaryMode: "relative", TemporaryRange: "1h", TemporaryAccessStartTime: &start}},
			http.StatusBadRequest, "Identity must have at least one permanent role"},
		{"product roles", func(th *identitiesHarness) { th.members.projectType = "cert-manager" }, []service.ProjectRoleRequest{{Role: "viewer"}},
			http.StatusBadRequest, "Certificate Manager only supports Admin and Member roles."},
		{"outranked", func(th *identitiesHarness) { th.members.outranked = true }, []service.ProjectRoleRequest{{Role: "admin"}},
			http.StatusForbidden, "Failed to create identity project membership"},
		{"custom role without rbac", nil, []service.ProjectRoleRequest{{Role: "deployer"}}, http.StatusBadRequest, ""},
		{"unknown custom role", func(th *identitiesHarness) { th.writes.rbac = true }, []service.ProjectRoleRequest{{Role: "ghost"}},
			http.StatusNotFound, "One or more custom roles not found"},
	}
	for _, tc := range tests {
		t.Run(tc.name, func(t *testing.T) {
			th := newIdentitiesHarness(t)
			if tc.setup != nil {
				tc.setup(th)
			}
			before := len(th.writes.members)
			_, err := th.svc.CreateManaged(t.Context(), th.actor, uuid.NewString(), service.CreateProjectIdentityInput{Name: "runner", Roles: tc.roles})
			wantStatus(t, err, tc.status, tc.message)
			if len(th.writes.members) != before || len(th.members.projectRoles) != 0 || th.writes.synced != 0 {
				t.Errorf("state changed: %d -> %d org members, %d project memberships", before, len(th.writes.members), len(th.members.projectRoles))
			}
		})
	}
}

func TestIdentitiesDeleteManaged(t *testing.T) {
	projectID := uuid.NewString()
	th := newIdentitiesHarness(t)
	identity := th.addManaged(t, projectID, "runner")

	th.project.outranked = true
	_, err := th.svc.DeleteManaged(t.Context(), th.actor, projectID, identity.ID())
	wantStatus(t, err, http.StatusForbidden, "Failed to remove a more privileged identity from the project")
	th.stored(t, identity.ID())
	th.project.outranked = false

	th.members.projectType, th.members.lastAdmin = "pam", true
	_, err = th.svc.DeleteManaged(t.Context(), th.actor, projectID, identity.ID())
	wantStatus(t, err, http.StatusBadRequest, "Privileged Access Manager must keep at least one admin")
	th.stored(t, identity.ID())

	th.members.lastAdmin = false
	deleted, err := th.svc.DeleteManaged(t.Context(), th.actor, projectID, identity.ID())
	if err != nil || deleted.ID() != identity.ID() {
		t.Fatalf("DeleteManaged: %v, %v", deleted, err)
	}
	if stored, _ := th.identities.FindByID(t.Context(), identity.ID()); stored != nil {
		t.Error("identity still stored")
	}
}
