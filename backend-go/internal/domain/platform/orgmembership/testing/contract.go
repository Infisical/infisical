package orgmembershiptest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/orgmembership/store"
)

func RunStoreContract(t *testing.T, s store.Store, org, group, membership, userMembership uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	user, err := s.FindUser(ctx, userMembership)
	require.NoError(t, err)
	require.NotNil(t, user)
	require.Equal(t, userMembership, user.ID)
	missing, err := s.FindUser(ctx, uuid.New())
	require.NoError(t, err)
	require.Nil(t, missing)
	link, err := s.FindGroupLink(ctx, org, group)
	require.NoError(t, err)
	require.NotNil(t, link)
	_, err = s.DeleteGroupLink(ctx, org, group, membership, link.Record().UpdatedAt.Add(time.Second))
	require.NoError(t, err)
	link, err = s.FindGroupLink(ctx, org, group)
	require.NoError(t, err)
	require.NotNil(t, link)
	removed, err := s.DeleteGroupLink(ctx, org, group, membership, link.Record().UpdatedAt)
	require.NoError(t, err)
	require.NotNil(t, removed)
	require.Equal(t, membership, removed.ID)
	link, err = s.FindGroupLink(ctx, org, group)
	require.NoError(t, err)
	require.Nil(t, link)
}
