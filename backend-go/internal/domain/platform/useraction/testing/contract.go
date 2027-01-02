package useractiontest

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/useraction/store"
)

// RunStoreContract checks the behavior every store.Store shares. Both users must exist.
func RunStoreContract(t *testing.T, s store.Store, userID, otherUserID string) {
	ctx := context.Background()

	found, err := s.Find(ctx, userID, "first_time_secrets_pushed")
	require.NoError(t, err)
	require.Nil(t, found)

	created, err := s.Insert(ctx, userID, "first_time_secrets_pushed")
	require.NoError(t, err)
	require.NotEmpty(t, created.ID)
	require.Equal(t, userID, created.UserID)
	require.Equal(t, "first_time_secrets_pushed", created.Action)
	require.False(t, created.CreatedAt.IsZero())

	found, err = s.Find(ctx, userID, "first_time_secrets_pushed")
	require.NoError(t, err)
	require.Equal(t, created.ID, found.ID)

	for _, miss := range [][2]string{{otherUserID, "first_time_secrets_pushed"}, {userID, "another_action"}} {
		found, err = s.Find(ctx, miss[0], miss[1])
		require.NoError(t, err)
		require.Nil(t, found)
	}
}
