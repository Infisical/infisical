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
	customRoles map[string]string
	rbac        bool
	cannotGrant bool
	full        bool
	members     map[string]string
	metadata    map[string][]service.MetadataEntry
	synced      int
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

func (f *fakeIdentityWrites) AssertRoomIn(context.Context, *pgtx.Tx, string) error {
	if f.full {
		return errutil.BadRequest("Failed to create identity due to identity limit reached. Upgrade plan to create more identities.")
	}
	return nil
}

func (f *fakeIdentityWrites) Sync(context.Context, string) { f.synced++ }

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

type identitiesHarness struct {
	writes *fakeIdentityWrites
	*harness
	access *fakeOrgIdentityAccess
	svc    *service.Identities
	actor  *auth.Identity
}

func newIdentitiesHarness(t *testing.T) *identitiesHarness {
	t.Helper()
	h := newHarness(t)
	th := &identitiesHarness{harness: h, access: &fakeOrgIdentityAccess{adminIDs: map[string]bool{}}}
	th.writes = &fakeIdentityWrites{
		customRoles: map[string]string{"auditor": uuid.NewString()}, members: map[string]string{}, metadata: map[string][]service.MetadataEntry{},
	}
	stores := service.Stores{Identities: h.identities, AccessTokens: h.tokens, Revocations: h.revocations}
	th.svc = service.NewIdentities(service.IdentitiesDeps{
		Identities: h.identities, Memberships: h.memberships, Access: th.access, Admins: th.access, RootOrgs: th.access,
		Roles: th.writes, Seats: th.writes, MembershipWriter: th.writes,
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
