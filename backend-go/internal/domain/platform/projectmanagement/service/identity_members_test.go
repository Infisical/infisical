package service_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	pmtest "github.com/infisical/api/internal/domain/platform/projectmanagement/testing"
)

func TestIdentityMembershipLifecycle(t *testing.T) {
	f := pmtest.NewIdentityMembersFixture(t)
	s, ctx, p, id := f.Management, t.Context(), f.Project.ID(), f.Target.ID.String()
	list, count, err := s.ListIdentityMembers(ctx, f.Actor, p, service.IdentityMemberPage{})
	require.NoError(t, err)
	require.Empty(t, list)
	require.Zero(t, count)
	available, err := s.AvailableIdentityMembers(ctx, f.Actor, p)
	require.NoError(t, err)
	require.Equal(t, []service.IdentityFact{f.Target}, available)
	_, err = s.ChangeIdentityMember(ctx, f.Actor, p, id, "create", nil)
	require.EqualError(t, err, "Identity must have at least one permanent role")
	f.Active = false
	roles := []ac.RoleInput{{Role: "viewer"}}
	_, err = s.ChangeIdentityMember(ctx, f.Actor, p, id, "create", roles)
	require.ErrorContains(t, err, "is not an active member of this organization")
	require.Nil(t, f.Member)
	require.Zero(t, f.Changes)
	f.Active = true
	m, err := s.ChangeIdentityMember(ctx, f.Actor, p, id, "create", roles)
	require.NoError(t, err)
	before := m.Record()
	_, err = s.ChangeIdentityMember(ctx, f.Actor, p, id, "create", roles)
	require.EqualError(t, err, "Identity is already a member")
	require.Equal(t, before, f.Member.Record())
	require.Equal(t, 1, f.Changes)
	list, count, err = s.ListIdentityMembers(ctx, f.Actor, p, service.IdentityMemberPage{Search: "DEPLOY", Roles: []string{"viewer"}})
	require.NoError(t, err)
	require.Equal(t, 1, count)
	require.Len(t, list, 1)
	require.Equal(t, []string{"universal-auth"}, list[0].Details.LockedMethods)
	found, err := s.GetIdentityMember(ctx, f.Actor, p, id, false)
	require.NoError(t, err)
	require.Equal(t, m.ID(), found.Membership.ID())
	require.Len(t, found.Details.Metadata, 1)
	found, err = s.GetIdentityMemberByMembershipID(ctx, f.Actor, m.ID().String())
	require.NoError(t, err)
	require.Equal(t, m.ID(), found.Membership.ID())
	_, err = s.GetIdentityMemberByMembershipID(ctx, f.Actor, uuid.NewString())
	require.ErrorContains(t, err, "not found")
	f.MembershipRole = "viewer"
	_, err = s.ChangeIdentityMember(ctx, f.Actor, p, id, "edit", []ac.RoleInput{{Role: "admin"}})
	require.ErrorContains(t, err, "You are not allowed to edit")
	_, err = s.ChangeIdentityMember(ctx, f.Actor, p, id, "delete", nil)
	require.ErrorContains(t, err, "You are not allowed to delete")
	require.Equal(t, before, f.Member.Record())
	f.MembershipRole = "admin"
	changed, err := s.ChangeIdentityMember(ctx, f.Actor, p, id, "edit", []ac.RoleInput{{Role: "member"}})
	require.NoError(t, err)
	require.True(t, changed.AssignsRole("member"))
	require.Equal(t, m.ID(), changed.ID())
	removed, err := s.ChangeIdentityMember(ctx, f.Actor, p, id, "delete", nil)
	require.NoError(t, err)
	require.Equal(t, m.ID(), removed.ID())
	require.Nil(t, f.Member)
	require.Equal(t, 2, f.Changes)
	_, err = s.GetIdentityMember(ctx, f.Actor, p, id, false)
	require.EqualError(t, err, "Identity membership not found")
}

func TestIdentityMembershipRejectsManagedIdentityAndOrgRead(t *testing.T) {
	f := pmtest.NewIdentityMembersFixture(t)
	s, ctx, p, id := f.Management, t.Context(), f.Project.ID(), f.Target.ID.String()
	other := "different-project"
	f.Target.ProjectID = &other
	roles := []ac.RoleInput{{Role: "viewer"}}
	for action, verb := range map[string]string{"create": "create", "edit": "update", "delete": "delete"} {
		_, err := s.ChangeIdentityMember(ctx, f.Actor, p, id, action, roles)
		require.EqualError(t, err, "Failed to "+verb+" project membership for a project scoped identity")
	}
	require.Nil(t, f.Member)
	require.Zero(t, f.Changes)
	f.OrgRead = false
	_, err := s.AvailableIdentityMembers(ctx, f.Actor, "unknown")
	require.EqualError(t, err, "Cannot read organization identities")
}
