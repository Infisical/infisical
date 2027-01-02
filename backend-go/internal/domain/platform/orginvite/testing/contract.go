package orginvitetest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/orginvite/store"
)

func RunStoreContract(t *testing.T, s store.Store, org uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	u, err := s.FindUser(ctx, "missing@example.org")
	require.NoError(t, err)
	require.Nil(t, u)
	u, err = s.EnsureUser(ctx, "invitee@example.org")
	require.NoError(t, err)
	again, err := s.EnsureUser(ctx, u.Email)
	require.NoError(t, err)
	require.Equal(t, u.ID, again.ID)
	m, err := ac.NewMembership(ac.NewMembershipInput{Scope: ac.OrgScope(org), Actor: ac.Actor{ID: u.ID, Kind: ac.ActorUser},
		Status: ac.OrgMembershipInvited, Roles: []ac.RoleInput{{Role: "member"}}}, time.Now())
	require.NoError(t, err)
	require.NoError(t, s.InsertMembership(ctx, m))
	actual, err := s.FindMembership(ctx, org, u.ID)
	require.NoError(t, err)
	require.True(t, actual.IsPendingInvitation())
	require.NoError(t, s.ReplaceCode(ctx, org, u.ID, "old", time.Now()))
	old, err := s.FindCode(ctx, org, u.ID)
	require.NoError(t, err)
	require.NoError(t, s.ReplaceCode(ctx, org, u.ID, "new", time.Now()))
	deleted, err := s.DeleteCode(ctx, old.ID)
	require.NoError(t, err)
	require.False(t, deleted)
	current, err := s.FindCode(ctx, org, u.ID)
	require.NoError(t, err)
	require.Equal(t, "new", current.Hash)
	deleted, err = s.DeleteCode(ctx, current.ID)
	require.NoError(t, err)
	require.True(t, deleted)
	missing, err := s.FindCode(ctx, org, u.ID)
	require.NoError(t, err)
	require.Nil(t, missing)
}
