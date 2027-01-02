package service_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
	"github.com/infisical/api/internal/domain/certificates/codesigning/service"
	codesigningtest "github.com/infisical/api/internal/domain/certificates/codesigning/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type removedApprover struct {
	signerID uuid.UUID
	member   models.MemberRef
}

type fakeApprovers struct {
	removed []removedApprover
	err     error
}

func (a *fakeApprovers) RemoveSignerApprover(_ context.Context, _ *pgtx.Tx, _ string, signerID uuid.UUID, member models.MemberRef) error {
	if a.err != nil {
		return a.err
	}
	a.removed = append(a.removed, removedApprover{signerID: signerID, member: member})
	return nil
}

const memberProject = "project-1"

func (e *env) memberSigner(t *testing.T) service.MemberScope {
	t.Helper()
	rec := e.store.SeedSigner(models.Record{ProjectID: memberProject, Name: "release", Status: models.StatusActive, OwnerOrgID: e.actor.OrgID})
	return service.MemberScope{ProjectID: memberProject, SignerID: rec.ID}
}

func strp(s string) *string { return &s }

// seedPrincipal makes a user, identity or group that may join the signer: in the org and in the project.
func (e *env) seedPrincipal(kind models.MemberKind) models.MemberRef {
	ref := models.MemberRef{Kind: kind, ID: uuid.New()}
	switch kind {
	case models.MemberUser:
		e.store.SeedUser(codesigningtest.FakeUser{ID: ref.ID, FirstName: strp("Ada"), LastName: strp("Lovelace"), Email: strp("ada@example.com"), Username: "ada@example.com"})
	case models.MemberIdentity:
		e.store.SeedIdentity(codesigningtest.FakeIdentity{ID: ref.ID, Name: "ci", AuthMethod: strp("universal-auth")})
	case models.MemberGroup:
		e.store.SeedGroup(codesigningtest.FakeGroup{ID: ref.ID, Name: "Release", Slug: "release"})
	}
	e.store.SeedOrgMembership(e.actor.OrgID, ref, true)
	e.store.SeedProjectMembership(memberProject, ref)
	return ref
}

func requireAppErr(t *testing.T, err error, status int, message string) {
	t.Helper()
	var appErr *errutil.Error
	require.ErrorAs(t, err, &appErr)
	require.Equal(t, status, appErr.Status)
	require.Equal(t, message, appErr.Message)
}

func TestAddMember_CreatesMembershipWithDetails(t *testing.T) {
	for _, kind := range []models.MemberKind{models.MemberUser, models.MemberIdentity, models.MemberGroup} {
		t.Run(string(kind), func(t *testing.T) {
			e := newEnv(t, models.RoleAdmin)
			scope := e.memberSigner(t)
			ref := e.seedPrincipal(kind)

			added, err := e.svc.AddMember(t.Context(), e.actor, scope, ref, "operator")
			require.NoError(t, err)
			require.Equal(t, "operator", added.Role)
			require.Equal(t, kind, added.Kind())
			require.NotNil(t, added.Details)
			listed, err := e.svc.ListMembers(t.Context(), e.actor, scope, kind)
			require.NoError(t, err)
			require.Len(t, listed, 1)
			if kind == models.MemberGroup {
				require.Empty(t, e.store.LockedActors())
			} else {
				require.Equal(t, []uuid.UUID{ref.ID}, e.store.LockedActors())
			}
		})
	}
}

func TestAddMember_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		role    models.Role
		setup   func(e *env, scope service.MemberScope) (models.MemberRef, string)
		status  int
		message string
	}{
		{
			name: "auditor cannot manage members", role: models.RoleAuditor,
			setup: func(e *env, _ service.MemberScope) (models.MemberRef, string) {
				return e.seedPrincipal(models.MemberUser), "operator"
			},
			status: 403,
		},
		{
			name: "unknown role", role: models.RoleAdmin,
			setup: func(e *env, _ service.MemberScope) (models.MemberRef, string) {
				return e.seedPrincipal(models.MemberUser), "owner"
			},
			status: 400, message: "Unknown signer role 'owner'. Expected one of: admin, operator, auditor.",
		},
		{
			name: "already a member", role: models.RoleAdmin,
			setup: func(e *env, scope service.MemberScope) (models.MemberRef, string) {
				ref := e.seedPrincipal(models.MemberIdentity)
				e.store.SeedMember(scope.ProjectID, scope.SignerID, ref, "operator")
				return ref, "admin"
			},
			status: 400, message: "This identity is already a member of this Signer.",
		},
		{
			name: "not in the project", role: models.RoleAdmin,
			setup: func(e *env, _ service.MemberScope) (models.MemberRef, string) {
				ref := models.MemberRef{Kind: models.MemberIdentity, ID: uuid.New()}
				e.store.SeedOrgMembership(e.actor.OrgID, ref, true)
				return ref, "operator"
			},
			status: 400, message: "This machine identity can't be added here yet. Grant them access under Access Control first, then assign them to the signer.",
		},
		{
			name: "deactivated in the org", role: models.RoleAdmin,
			setup: func(e *env, _ service.MemberScope) (models.MemberRef, string) {
				ref := models.MemberRef{Kind: models.MemberUser, ID: uuid.New()}
				e.store.SeedOrgMembership(e.actor.OrgID, ref, false)
				e.store.SeedProjectMembership(memberProject, ref)
				return ref, "operator"
			},
			status: 400, message: "The actor is deactivated in this organization. Reactivate them before granting them access.",
		},
		{
			name: "not in the org", role: models.RoleAdmin,
			setup: func(e *env, _ service.MemberScope) (models.MemberRef, string) {
				ref := models.MemberRef{Kind: models.MemberGroup, ID: uuid.New()}
				e.store.SeedProjectMembership(memberProject, ref)
				return ref, "operator"
			},
			status: 400, message: "The actor is not a member of this organization. Invite them to the organization first.",
		},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			e := newEnv(t, tc.role)
			scope := e.memberSigner(t)
			ref, role := tc.setup(e, scope)
			before, err := e.store.ListMembers(t.Context(), scope.ProjectID, scope.SignerID)
			require.NoError(t, err)

			_, err = e.svc.AddMember(t.Context(), e.actor, scope, ref, role)
			var appErr *errutil.Error
			require.ErrorAs(t, err, &appErr)
			require.Equal(t, tc.status, appErr.Status)
			if tc.message != "" {
				require.Equal(t, tc.message, appErr.Message)
			}
			after, err := e.store.ListMembers(t.Context(), scope.ProjectID, scope.SignerID)
			require.NoError(t, err)
			require.Equal(t, before, after)
		})
	}
}

func TestAddMember_UserInOrgThroughGroup(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	scope := e.memberSigner(t)
	group := models.MemberRef{Kind: models.MemberGroup, ID: uuid.New()}
	e.store.SeedOrgMembership(e.actor.OrgID, group, true)
	user := models.MemberRef{Kind: models.MemberUser, ID: uuid.New()}
	e.store.SeedGroupMember(models.MemberUser, group.ID, user.ID)
	e.store.SeedProjectMembership(memberProject, user)

	_, err := e.svc.AddMember(t.Context(), e.actor, scope, user, "auditor")
	require.NoError(t, err)
}

func TestMembers_SignerOfAnotherProjectIsNotFound(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	scope := e.memberSigner(t)
	scope.ProjectID = "project-2"
	_, err := e.svc.ListMembers(t.Context(), e.actor, scope, models.MemberUser)
	requireAppErr(t, err, 404, "Signer with id '"+scope.SignerID.String()+"' not found.")
	require.Zero(t, e.perm.calls)
}

func TestAddUserMembers_ResolvesSkipsAndReportsUnresolved(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	scope := e.memberSigner(t)
	byID := e.seedPrincipal(models.MemberUser)
	byEmail := uuid.New()
	e.store.SeedUser(codesigningtest.FakeUser{ID: byEmail, Username: "grace@example.com"})
	e.store.SeedOrgMembership(e.actor.OrgID, models.MemberRef{Kind: models.MemberUser, ID: byEmail}, true)
	e.store.SeedProjectMembership(memberProject, models.MemberRef{Kind: models.MemberUser, ID: byEmail})
	existing := e.seedPrincipal(models.MemberUser)
	e.store.SeedMember(scope.ProjectID, scope.SignerID, existing, "operator")
	outsider := uuid.New()

	result, err := e.svc.AddUserMembers(t.Context(), e.actor, scope,
		[]uuid.UUID{byID.ID, existing.ID, outsider, byID.ID},
		[]string{"grace@example.com", "nobody@example.com"}, "auditor")
	require.NoError(t, err)
	require.Len(t, result.Members, 2)
	require.Equal(t, byID.ID, *result.Members[0].ActorUserID)
	require.Equal(t, byEmail, *result.Members[1].ActorUserID)
	require.Equal(t, []string{existing.ID.String()}, result.Skipped)
	require.Equal(t, []string{"nobody@example.com", outsider.String()}, result.Unresolved)
}

func TestAddUserMembers_RoleIsCheckedBeforeTheSigner(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	_, err := e.svc.AddUserMembers(t.Context(), e.actor, service.MemberScope{ProjectID: memberProject, SignerID: uuid.New()}, nil, []string{"a@b.c"}, "owner")
	requireAppErr(t, err, 400, "Unknown signer role 'owner'. Expected one of: admin, operator, auditor.")
}

func TestUpdateMemberRole_AuditorDropsUserAndGroupApprovers(t *testing.T) {
	for _, tc := range []struct {
		kind    models.MemberKind
		role    string
		removes bool
	}{
		{models.MemberUser, "auditor", true},
		{models.MemberGroup, "auditor", true},
		{models.MemberIdentity, "auditor", false},
		{models.MemberUser, "admin", false},
	} {
		t.Run(string(tc.kind)+"-"+tc.role, func(t *testing.T) {
			e := newEnv(t, models.RoleAdmin)
			scope := e.memberSigner(t)
			ref := e.seedPrincipal(tc.kind)
			e.store.SeedMember(scope.ProjectID, scope.SignerID, ref, "operator")

			updated, err := e.svc.UpdateMemberRole(t.Context(), e.actor, scope, ref, tc.role)
			require.NoError(t, err)
			require.Equal(t, tc.role, updated.Role)
			require.Nil(t, updated.CustomRoleID)
			listed, err := e.store.FindMember(t.Context(), scope.ProjectID, scope.SignerID, ref)
			require.NoError(t, err)
			require.Equal(t, tc.role, listed.Role)
			if tc.removes {
				require.Equal(t, []removedApprover{{scope.SignerID, ref}}, e.approvers.removed)
			} else {
				require.Empty(t, e.approvers.removed)
			}
		})
	}
}

func TestUpdateMemberRole_Rejections(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	scope := e.memberSigner(t)
	ref := e.seedPrincipal(models.MemberUser)

	_, err := e.svc.UpdateMemberRole(t.Context(), e.actor, scope, ref, "admin")
	requireAppErr(t, err, 404, "No signer membership found for user '"+ref.ID.String()+"' on signer '"+scope.SignerID.String()+"'.")

	e.store.SeedMember(scope.ProjectID, scope.SignerID, ref, "operator")
	e.approvers.err = errutil.InternalServer("approvals down")
	_, err = e.svc.UpdateMemberRole(t.Context(), e.actor, scope, ref, "auditor")
	require.Error(t, err)
	found, err := e.store.FindMember(t.Context(), scope.ProjectID, scope.SignerID, ref)
	require.NoError(t, err)
	require.Equal(t, "operator", found.Role, "a failed approver cleanup rolls back the role change")
}

func TestRemoveMember_DeletesAndDropsApprover(t *testing.T) {
	e := newEnv(t, models.RoleAdmin)
	scope := e.memberSigner(t)
	ref := e.seedPrincipal(models.MemberGroup)
	seeded := e.store.SeedMember(scope.ProjectID, scope.SignerID, ref, "operator")

	removed, err := e.svc.RemoveMember(t.Context(), e.actor, scope, ref)
	require.NoError(t, err)
	require.Equal(t, seeded.MembershipID, removed.MembershipID)
	require.Equal(t, []removedApprover{{scope.SignerID, ref}}, e.approvers.removed)
	found, err := e.store.FindMember(t.Context(), scope.ProjectID, scope.SignerID, ref)
	require.NoError(t, err)
	require.Nil(t, found)
}

func TestRemoveMember_OperatorIsRefusedAndNothingChanges(t *testing.T) {
	e := newEnv(t, models.RoleOperator)
	scope := e.memberSigner(t)
	ref := e.seedPrincipal(models.MemberIdentity)
	e.store.SeedMember(scope.ProjectID, scope.SignerID, ref, "operator")

	_, err := e.svc.RemoveMember(t.Context(), e.actor, scope, ref)
	require.Error(t, err)
	found, err := e.store.FindMember(t.Context(), scope.ProjectID, scope.SignerID, ref)
	require.NoError(t, err)
	require.NotNil(t, found)
}

func TestListEffectiveMembers_MergesDirectAndGroupRoles(t *testing.T) {
	e := newEnv(t, models.RoleAuditor)
	scope := e.memberSigner(t)
	direct := e.seedPrincipal(models.MemberUser)
	viaGroups := e.seedPrincipal(models.MemberUser)
	groupA := e.seedPrincipal(models.MemberGroup)
	groupB := e.seedPrincipal(models.MemberGroup)
	e.store.SeedMember(scope.ProjectID, scope.SignerID, direct, "auditor")
	e.store.SeedMember(scope.ProjectID, scope.SignerID, groupA, "operator")
	e.store.SeedMember(scope.ProjectID, scope.SignerID, groupB, "admin")
	e.store.SeedGroupMember(models.MemberUser, groupA.ID, direct.ID)
	e.store.SeedGroupMember(models.MemberUser, groupA.ID, viaGroups.ID)
	e.store.SeedGroupMember(models.MemberUser, groupB.ID, viaGroups.ID)
	e.store.SeedGroupMember(models.MemberUser, groupB.ID, uuid.New())

	members, err := e.svc.ListEffectiveMembers(t.Context(), e.actor, scope, models.MemberUser)
	require.NoError(t, err)
	require.Len(t, members, 2, "a group member with no user row is left out")
	require.Equal(t, direct.ID, members[0].ID)
	require.True(t, members[0].IsDirect)
	require.Equal(t, "auditor", members[0].Role)
	require.Equal(t, []uuid.UUID{groupA.ID}, members[0].ViaGroupIDs)
	require.Equal(t, viaGroups.ID, members[1].ID)
	require.False(t, members[1].IsDirect)
	require.Equal(t, "admin", members[1].Role)
	require.Equal(t, "Ada Lovelace", *members[1].Details.Name)
}

