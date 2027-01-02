package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/models"
	"github.com/infisical/api/internal/domain/platform/projectmember/service"
	"github.com/infisical/api/internal/domain/platform/projectmember/store"
	projectmembertest "github.com/infisical/api/internal/domain/platform/projectmember/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type mutationEffects struct{ denyCleanup bool }

func (*mutationEffects) EnsureOrganizationInvitations(context.Context, *auth.Identity, []string) error {
	return errutil.NotImplemented("Organization invitations unavailable")
}

func (*mutationEffects) CompleteInvitation(context.Context, *auth.Identity, *models.Project, []*access.Membership, []models.InviteTarget, []string, bool, bool) error {
	return nil
}

func (e *mutationEffects) AssertNotApprovers(context.Context, string, []uuid.UUID, string) error {
	if e.denyCleanup {
		return errutil.BadRequest("User is an approver")
	}
	return nil
}

func (*mutationEffects) CleanRemovedMembers(context.Context, *pgtx.Tx, []*access.Membership, service.RemovalKind) error {
	return nil
}

func (*mutationEffects) RecordRemoval(context.Context, *auth.Identity, service.RemovalKind, bool, []*access.Membership) {
}

type identityUsernames struct{}

func (identityUsernames) Canonical(_ context.Context, _, username string) (string, error) {
	return username, nil
}

func mutationFixture(t *testing.T) (*service.Service, *projectmembertest.FakeStore, *auth.Identity, string, *mutationEffects) {
	t.Helper()
	f := projectmembertest.NewFakeStore()
	org := f.NewOrg()
	p := f.NewProject(org)
	a := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: f.NewUser("owner@example.com"), OrgID: org}
	effects := &mutationEffects{}
	s := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Store: f, Usernames: identityUsernames{}, Invitation: effects, Removal: effects,
		Update: service.UpdateDeps{
			Permission: &updateStubs{}, Tx: pgtx.NewInMemoryRunner[store.Store](f, f.SnapshotMutations),
		},
	})
	return s, f, a, p, effects
}

func TestInviteMembers(t *testing.T) {
	s, f, a, p, _ := mutationFixture(t)
	ctx := t.Context()
	empty, err := s.InviteMembers(ctx, a, p, nil, nil, true)
	require.NoError(t, err)
	require.Empty(t, empty)
	user := f.NewUser("target@example.com")
	f.AddOrgMember(a.OrgID, user, false)
	_, err = s.InviteMembers(ctx, a, p, []string{"target@example.com"}, nil, true)
	require.ErrorContains(t, err, "is deactivated")
	current, err := f.FindByUser(ctx, a.OrgID, p, user)
	require.NoError(t, err)
	require.Nil(t, current)
	f.AddOrgMember(a.OrgID, user, true)
	added, err := s.InviteMembers(ctx, a, p, []string{"target@example.com", "target@example.com"}, nil, true)
	require.NoError(t, err)
	require.Len(t, added, 1)
	require.Equal(t, []string{"member"}, added[0].BoundedRoleSlugs(time.Now()))
	again, err := s.InviteMembers(ctx, a, p, []string{"target@example.com"}, nil, true)
	require.NoError(t, err)
	require.Empty(t, again)
}

func TestAddLegacyMembers(t *testing.T) {
	s, f, a, p, _ := mutationFixture(t)
	ctx := t.Context()
	user := f.NewUser("legacy@example.com")
	f.AddOrgMember(a.OrgID, user, true)
	keys := []models.LegacyProjectKey{{OrgMembershipID: f.OrgMemberID(a.OrgID, user), EncryptedKey: "encrypted", Nonce: "nonce"}}
	_, err := s.AddLegacyMembers(ctx, a, p, []models.LegacyProjectKey{{OrgMembershipID: uuid.New()}})
	require.ErrorContains(t, err, "Some users are not part of org")
	current, err := f.FindByUser(ctx, a.OrgID, p, user)
	require.NoError(t, err)
	require.Nil(t, current)
	added, err := s.AddLegacyMembers(ctx, a, p, keys)
	require.NoError(t, err)
	require.Len(t, added, 1)
	require.Equal(t, keys[0].OrgMembershipID, added[0].ID())
	_, err = s.AddLegacyMembers(ctx, a, p, keys)
	require.ErrorContains(t, err, "Some users are already part of project")
	current, err = f.FindByUser(ctx, a.OrgID, p, user)
	require.NoError(t, err)
	require.NotNil(t, current)
}

func TestRemoveMemberships(t *testing.T) {
	s, f, a, p, effects := mutationFixture(t)
	ctx := t.Context()
	user := f.NewUser("target@example.com")
	id := f.AddMember(p, user, "member")
	self := f.AddMember(p, a.ActorID, "member")
	empty, err := s.RemoveMemberships(ctx, a, p, nil, true)
	require.NoError(t, err)
	require.Empty(t, empty)
	_, err = s.RemoveMembership(ctx, a, p, self.String(), true)
	require.ErrorContains(t, err, "can't delete your own membership")
	effects.denyCleanup = true
	_, err = s.RemoveMemberships(ctx, a, p, []string{"target@example.com"}, true)
	require.ErrorContains(t, err, "approver")
	current, err := f.FindByUser(ctx, a.OrgID, p, user)
	require.NoError(t, err)
	require.Equal(t, id, current.ID)
	effects.denyCleanup = false
	removed, err := s.RemoveMembership(ctx, a, p, id.String(), true)
	require.NoError(t, err)
	require.Equal(t, id, removed.ID())
	id = f.AddMember(p, user, "member")
	bulk, err := s.RemoveMemberships(ctx, a, p, []string{"target@example.com"}, true)
	require.NoError(t, err)
	require.Len(t, bulk, 1)
	require.Equal(t, id, bulk[0].ID())
	current, err = f.FindByUser(ctx, a.OrgID, p, user)
	require.NoError(t, err)
	require.Nil(t, current)
}

func TestLeaveProject(t *testing.T) {
	s, f, a, p, effects := mutationFixture(t)
	ctx := t.Context()
	_, err := s.LeaveProject(ctx, a, p)
	require.ErrorContains(t, err, "Project members not found")
	f.AddMember(p, f.NewUser("another@example.com"), "member")
	f.AddProjectGroupUser(p, a.ActorID)
	_, err = s.LeaveProject(ctx, a, p)
	require.ErrorContains(t, err, "through a group rather than a direct membership")
	self := f.AddMember(p, a.ActorID, "member")
	effects.denyCleanup = true
	_, err = s.LeaveProject(ctx, a, p)
	require.ErrorContains(t, err, "approver")
	current, err := f.FindByUser(ctx, a.OrgID, p, a.ActorID)
	require.NoError(t, err)
	require.Equal(t, self, current.ID)
	effects.denyCleanup = false
	removed, err := s.LeaveProject(ctx, a, p)
	require.NoError(t, err)
	require.Equal(t, self, removed.ID())
	current, err = f.FindByUser(ctx, a.OrgID, p, a.ActorID)
	require.NoError(t, err)
	require.Nil(t, current)
}
