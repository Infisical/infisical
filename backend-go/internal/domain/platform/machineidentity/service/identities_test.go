package service_test

import (
	"context"
	"errors"
	"net/http"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeOrgIdentityAccess struct {
	denied    bool
	outranked bool
	rootOrg   *service.RootOrg
	adminIDs  map[string]bool
}

func (f *fakeOrgIdentityAccess) AssertOrgAccess(context.Context, *auth.Identity, service.IdentityAction) error {
	if f.denied {
		return errutil.Forbidden("denied")
	}
	return nil
}

func (f *fakeOrgIdentityAccess) AssertOutranks(_ context.Context, _ *auth.Identity, _ string, _ service.IdentityAction, message string) error {
	if f.outranked {
		return errutil.Forbidden("%s", message)
	}
	return nil
}

func (f *fakeOrgIdentityAccess) IsInstanceAdminIdentity(_ context.Context, identityID string) (bool, error) {
	return f.adminIDs[identityID], nil
}

func (f *fakeOrgIdentityAccess) FindIdentityRootOrg(context.Context, string) (*service.RootOrg, error) {
	return f.rootOrg, nil
}

// fakeIdentityWrites stands in for Access Control's membership writes, the role checks and the seat limit.
type fakeIdentityWrites struct {
	customRoles   map[string]string
	rbac          bool
	cannotGrant   bool
	full          bool
	members       map[string]string
	metadata      map[string][]service.MetadataEntry
	synced        int
	alertsDeleted []string
}

func (f *fakeIdentityWrites) ResolveOrgRole(_ context.Context, _, slug string) (*string, error) {
	if id, ok := f.customRoles[slug]; ok {
		return &id, nil
	}
	if slug == "admin" || slug == "member" || slug == "no-access" {
		return nil, nil //nolint:nilnil // built-in role
	}
	return nil, errutil.NotFound("Role not found")
}

func (f *fakeIdentityWrites) CustomRolesAllowed(context.Context, string) bool { return f.rbac }

func (f *fakeIdentityWrites) AssertCanGrant(_ context.Context, _ *auth.Identity, _, message string) error {
	if f.cannotGrant {
		return errutil.Forbidden("%s", message)
	}
	return nil
}

func (f *fakeIdentityWrites) AssertRoom(ctx context.Context, orgID string) error {
	return f.AssertRoomIn(ctx, nil, orgID)
}

func (f *fakeIdentityWrites) AssertRoomIn(context.Context, *pgtx.Tx, string) error {
	if f.full {
		return errutil.BadRequest("Failed to create identity due to identity limit reached. Upgrade plan to create more identities.")
	}
	return nil
}

func (f *fakeIdentityWrites) Sync(context.Context, string)    { f.synced++ }
func (f *fakeIdentityWrites) SyncAll(context.Context, string) { f.synced++ }

func (f *fakeIdentityWrites) AssertCanManageIdentityOf(context.Context, *auth.Identity, string) error {
	return nil
}

func (f *fakeIdentityWrites) DeleteForIdentityIn(_ context.Context, _ *pgtx.Tx, identityID string) error {
	f.alertsDeleted = append(f.alertsDeleted, identityID)
	return nil
}

func (f *fakeIdentityWrites) ChangeOrgRoleIn(_ context.Context, _ *pgtx.Tx, _, identityID, role string, _ *string) error {
	f.members[identityID] = role
	return nil
}

func (f *fakeIdentityWrites) AddOrgMemberIn(_ context.Context, _ *pgtx.Tx, _, identityID, role string, _ *string) error {
	f.members[identityID] = role
	return nil
}

func (f *fakeIdentityWrites) ReplaceMetadataIn(_ context.Context, _ *pgtx.Tx, _, identityID string, metadata []service.MetadataEntry) ([]service.IdentityMetadata, error) {
	f.metadata[identityID] = metadata
	stored := make([]service.IdentityMetadata, 0, len(metadata))
	for _, entry := range metadata {
		stored = append(stored, service.IdentityMetadata{ID: uuid.NewString(), Key: entry.Key, Value: entry.Value})
	}
	return stored, nil
}

func (f *fakeIdentityWrites) ListMetadata(_ context.Context, identityIDs []string) (map[string][]service.IdentityMetadata, error) {
	byIdentity := map[string][]service.IdentityMetadata{}
	for _, id := range identityIDs {
		byIdentity[id] = []service.IdentityMetadata{}
		for _, entry := range f.metadata[id] {
			byIdentity[id] = append(byIdentity[id], service.IdentityMetadata{ID: uuid.NewString(), Key: entry.Key, Value: entry.Value})
		}
	}
	return byIdentity, nil
}

type identitiesHarness struct {
	writes *fakeIdentityWrites
	*harness
	access  *fakeOrgIdentityAccess
	project *fakeProjectIdentityAccess
	members *fakeProjectMembers
	svc     *service.Identities
	actor   *auth.Identity
}

func newIdentitiesHarness(t *testing.T) *identitiesHarness {
	t.Helper()
	h := newHarness(t)
	th := &identitiesHarness{harness: h, access: &fakeOrgIdentityAccess{adminIDs: map[string]bool{}}}
	th.writes = &fakeIdentityWrites{
		customRoles: map[string]string{"auditor": uuid.NewString()}, members: map[string]string{}, metadata: map[string][]service.MetadataEntry{},
	}
	stores := service.Stores{Identities: h.identities, AccessTokens: h.tokens, Revocations: h.revocations}
	th.project = &fakeProjectIdentityAccess{}
	th.members = &fakeProjectMembers{projectRoles: map[string][]service.ProjectRoleGrant{}, customRoles: map[string]string{"deployer": uuid.NewString()}}
	th.svc = service.NewIdentities(service.IdentitiesDeps{
		ProjectAccess: th.project, ProjectMembers: th.members, Lockouts: th.project,
		Identities: h.identities, Memberships: h.memberships, Access: th.access, Admins: th.access, RootOrgs: th.access,
		Roles: th.writes, Seats: th.writes, MembershipWriter: th.writes, Metadata: th.writes, Alerts: th.writes,
		AccessTokens: h.accessToken, Now: func() time.Time { return h.now },
		Tx: pgtx.NewInMemoryRunner(stores, func() func() {
			restoreIdentities, restoreRevocations := h.identities.Snapshot(), h.revocations.Snapshot()
			return func() {
				restoreIdentities()
				restoreRevocations()
			}
		}),
	})
	th.actor = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.MustParse(h.orgID)}
	return th
}

func (th *identitiesHarness) assertUnchanged(t *testing.T, wantDisabled bool, wantMarkers int) {
	t.Helper()
	stored, err := th.identities.FindByID(t.Context(), th.identity.ID())
	if err != nil || stored == nil {
		t.Fatalf("FindByID: %v, %v", stored, err)
	}
	if stored.IsDisabled() != wantDisabled {
		t.Errorf("isDisabled = %v, want %v", stored.IsDisabled(), wantDisabled)
	}
	if got := th.revocations.Count(); got != wantMarkers {
		t.Errorf("revocation markers = %d, want %d", got, wantMarkers)
	}
}

func TestIdentitiesSetDisabled(t *testing.T) {
	t.Run("disabling marks the identity's tokens revoked and enabling clears the marker", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		disabled, err := th.svc.SetDisabled(t.Context(), th.actor, th.identity.ID(), true)
		if err != nil {
			t.Fatalf("SetDisabled(true): %v", err)
		}
		if !disabled.IsDisabled() {
			t.Error("the returned identity is not disabled")
		}
		th.assertUnchanged(t, true, 1)

		again, err := th.svc.SetDisabled(t.Context(), th.actor, th.identity.ID(), true)
		if err != nil || !again.IsDisabled() {
			t.Fatalf("SetDisabled(true) twice: %v, %v", again, err)
		}
		th.assertUnchanged(t, true, 1)

		enabled, err := th.svc.SetDisabled(t.Context(), th.actor, th.identity.ID(), false)
		if err != nil {
			t.Fatalf("SetDisabled(false): %v", err)
		}
		if enabled.IsDisabled() {
			t.Error("the returned identity is still disabled")
		}
		th.assertUnchanged(t, false, 0)
	})

	rejections := []struct {
		name    string
		arrange func(th *identitiesHarness) (identityID string)
		status  int
		message string
	}{
		{
			name:    "an identity outside the actor's org is not found before any permission check",
			arrange: func(th *identitiesHarness) string { th.access.denied = true; return uuid.NewString() },
			status:  http.StatusNotFound,
		},
		{
			name:    "the actor lacks the edit permission",
			arrange: func(th *identitiesHarness) string { th.access.denied = true; return th.identity.ID() },
			status:  http.StatusForbidden, message: "denied",
		},
		{
			name: "only an instance admin changes an instance admin identity",
			arrange: func(th *identitiesHarness) string {
				th.access.adminIDs[th.identity.ID()] = true
				return th.identity.ID()
			},
			status:  http.StatusForbidden,
			message: "You are attempting to modify an instance admin identity. This requires elevated instance admin privileges",
		},
		{
			name: "an identity cannot disable itself",
			arrange: func(th *identitiesHarness) string {
				th.actor = &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.MustParse(th.identity.ID()), OrgID: th.actor.OrgID}
				return th.identity.ID()
			},
			status:  http.StatusBadRequest,
			message: "A machine identity can't disable itself. Ask an admin or another identity to disable it.",
		},
		{
			name:    "the identity holds privileges the actor lacks",
			arrange: func(th *identitiesHarness) string { th.access.outranked = true; return th.identity.ID() },
			status:  http.StatusForbidden, message: "Failed to disable or enable a more privileged identity",
		},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			th := newIdentitiesHarness(t)
			identityID := tc.arrange(th)
			_, err := th.svc.SetDisabled(t.Context(), th.actor, identityID, true)
			var appErr *errutil.Error
			if !errors.As(err, &appErr) || appErr.Status != tc.status {
				t.Fatalf("err = %v, want status %d", err, tc.status)
			}
			if tc.message != "" && appErr.Message != tc.message {
				t.Errorf("message = %q, want %q", appErr.Message, tc.message)
			}
			th.assertUnchanged(t, false, 0)
		})
	}
}

func TestIdentitiesRootOrg(t *testing.T) {
	th := newIdentitiesHarness(t)
	th.access.rootOrg = &service.RootOrg{ID: th.orgID, Name: "Acme", Slug: "acme"}
	org, err := th.svc.RootOrg(t.Context(), th.identity.ID())
	if err != nil || org == nil || org.Slug != "acme" {
		t.Fatalf("RootOrg = %v, %v", org, err)
	}
}

func TestIdentitiesCreate(t *testing.T) {
	t.Run("stores the identity with its org role and metadata", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		created, err := th.svc.Create(t.Context(), th.actor, service.CreateIdentityInput{
			OrgID: th.orgID, Name: "ci", Role: "member", HasDeleteProtection: true,
			Metadata: []service.MetadataEntry{{Key: "team", Value: "infra"}},
		})
		if err != nil {
			t.Fatalf("Create: %v", err)
		}
		stored, err := th.identities.FindByID(t.Context(), created.Identity.ID())
		if err != nil || stored == nil || stored.Name() != "ci" || !stored.HasDeleteProtection() {
			t.Fatalf("stored identity = %v, %v", stored, err)
		}
		if th.writes.members[stored.ID()] != "member" {
			t.Errorf("org role = %q, want member", th.writes.members[stored.ID()])
		}
		if len(created.Metadata) != 1 || created.Metadata[0].Key != "team" {
			t.Errorf("metadata = %v", created.Metadata)
		}
		if th.writes.synced != 1 {
			t.Errorf("seat syncs = %d, want 1", th.writes.synced)
		}
	})

	rejections := []struct {
		name    string
		arrange func(th *identitiesHarness, in *service.CreateIdentityInput)
		status  int
		message string
	}{
		{
			name:    "another organization than the token's",
			arrange: func(_ *identitiesHarness, in *service.CreateIdentityInput) { in.OrgID = uuid.NewString() },
			status:  http.StatusForbidden,
		},
		{
			name:    "the actor lacks the create permission",
			arrange: func(th *identitiesHarness, _ *service.CreateIdentityInput) { th.access.denied = true },
			status:  http.StatusForbidden, message: "denied",
		},
		{
			name:    "a custom role without the RBAC plan feature",
			arrange: func(_ *identitiesHarness, in *service.CreateIdentityInput) { in.Role = "auditor" },
			status:  http.StatusBadRequest,
			message: "Failed to assign custom role to identity due to plan RBAC restriction. Upgrade to Infisical Enterprise to assign custom roles.",
		},
		{
			name:    "a role the actor may not grant",
			arrange: func(th *identitiesHarness, _ *service.CreateIdentityInput) { th.writes.cannotGrant = true },
			status:  http.StatusForbidden, message: "Failed to create identity",
		},
		{
			name:    "the plan's identity limit is reached",
			arrange: func(th *identitiesHarness, _ *service.CreateIdentityInput) { th.writes.full = true },
			status:  http.StatusBadRequest,
			message: "Failed to create identity due to identity limit reached. Upgrade plan to create more identities.",
		},
		{
			name:    "a name with control characters",
			arrange: func(_ *identitiesHarness, in *service.CreateIdentityInput) { in.Name = "ci\x1b[0m" },
			status:  http.StatusBadRequest,
		},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			th := newIdentitiesHarness(t)
			in := service.CreateIdentityInput{OrgID: th.orgID, Name: "ci", Role: "member"}
			tc.arrange(th, &in)
			_, err := th.svc.Create(t.Context(), th.actor, in)
			var appErr *errutil.Error
			if !errors.As(err, &appErr) || appErr.Status != tc.status {
				t.Fatalf("err = %v, want status %d", err, tc.status)
			}
			if tc.message != "" && appErr.Message != tc.message {
				t.Errorf("message = %q, want %q", appErr.Message, tc.message)
			}
			if len(th.writes.members) != 0 || th.writes.synced != 0 {
				t.Errorf("a refused create wrote a membership or synced seats: %v, %d", th.writes.members, th.writes.synced)
			}
		})
	}
}

func TestIdentitiesUpdate(t *testing.T) {
	name, role, on, off := "renamed", "admin", true, false

	t.Run("renames, protects, changes the role and replaces metadata", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		updated, err := th.svc.Update(t.Context(), th.actor, th.identity.ID(), service.UpdateIdentityInput{
			Name: &name, Role: &role, HasDeleteProtection: &on, Metadata: []service.MetadataEntry{{Key: "k", Value: "v"}},
		})
		if err != nil {
			t.Fatalf("Update: %v", err)
		}
		if updated.Identity.Name() != "renamed" || !updated.Identity.HasDeleteProtection() || len(updated.Metadata) != 1 {
			t.Errorf("updated = %+v, metadata %v", updated.Identity.Record(), updated.Metadata)
		}
		if th.writes.members[th.identity.ID()] != "admin" {
			t.Errorf("org role = %q, want admin", th.writes.members[th.identity.ID()])
		}
	})

	t.Run("hasDeleteProtection false alone changes nothing", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		if _, err := th.svc.Update(t.Context(), th.actor, th.identity.ID(), service.UpdateIdentityInput{HasDeleteProtection: &on}); err != nil {
			t.Fatalf("protect: %v", err)
		}
		updated, err := th.svc.Update(t.Context(), th.actor, th.identity.ID(), service.UpdateIdentityInput{HasDeleteProtection: &off})
		if err != nil {
			t.Fatalf("Update: %v", err)
		}
		if !updated.Identity.HasDeleteProtection() {
			t.Error("delete protection was turned off by hasDeleteProtection:false alone")
		}
	})

	rejections := []struct {
		name    string
		arrange func(th *identitiesHarness)
		status  int
	}{
		{"the actor lacks the edit permission", func(th *identitiesHarness) { th.access.denied = true }, http.StatusForbidden},
		{"a role the actor may not grant", func(th *identitiesHarness) { th.writes.cannotGrant = true }, http.StatusForbidden},
		{"a more privileged identity", func(th *identitiesHarness) { th.access.outranked = true }, http.StatusForbidden},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			th := newIdentitiesHarness(t)
			tc.arrange(th)
			_, err := th.svc.Update(t.Context(), th.actor, th.identity.ID(), service.UpdateIdentityInput{Name: &name, Role: &role})
			var appErr *errutil.Error
			if !errors.As(err, &appErr) || appErr.Status != tc.status {
				t.Fatalf("err = %v, want status %d", err, tc.status)
			}
			stored, _ := th.identities.FindByID(t.Context(), th.identity.ID())
			if stored.Name() == "renamed" || len(th.writes.members) != 0 {
				t.Errorf("a refused update changed the identity: %q, %v", stored.Name(), th.writes.members)
			}
		})
	}
}

func TestIdentitiesDelete(t *testing.T) {
	t.Run("deletes the identity, its alerts and refuses its tokens", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		if _, err := th.svc.Delete(t.Context(), th.actor, th.identity.ID()); err != nil {
			t.Fatalf("Delete: %v", err)
		}
		if stored, _ := th.identities.FindByID(t.Context(), th.identity.ID()); stored != nil {
			t.Error("the identity is still stored")
		}
		if len(th.writes.alertsDeleted) != 1 || th.writes.synced != 1 {
			t.Errorf("alerts deleted = %v, seat syncs = %d", th.writes.alertsDeleted, th.writes.synced)
		}
	})

	t.Run("refuses a delete-protected identity", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		on := true
		if _, err := th.svc.Update(t.Context(), th.actor, th.identity.ID(), service.UpdateIdentityInput{HasDeleteProtection: &on}); err != nil {
			t.Fatalf("protect: %v", err)
		}
		_, err := th.svc.Delete(t.Context(), th.actor, th.identity.ID())
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Status != http.StatusBadRequest {
			t.Fatalf("err = %v, want 400", err)
		}
		if stored, _ := th.identities.FindByID(t.Context(), th.identity.ID()); stored == nil {
			t.Error("a refused delete removed the identity")
		}
	})

	t.Run("an unknown identity is not found before the permission check", func(t *testing.T) {
		th := newIdentitiesHarness(t)
		th.access.denied = true
		_, err := th.svc.Delete(t.Context(), th.actor, uuid.NewString())
		var appErr *errutil.Error
		if !errors.As(err, &appErr) || appErr.Status != http.StatusNotFound {
			t.Fatalf("err = %v, want 404", err)
		}
	})
}
