package announcementtest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/announcement/store"
)

func RunStoreContract(t *testing.T, st store.Store, first, second uuid.UUID, createdAt time.Time) {
	t.Helper()
	ctx := t.Context()
	missing := uuid.New()
	state, err := st.FindUserState(ctx, missing)
	require.NoError(t, err)
	require.Nil(t, state)
	state, err = st.MarkSeen(ctx, missing, "anything")
	require.NoError(t, err)
	require.Nil(t, state)
	state, err = st.FindUserState(ctx, first)
	require.NoError(t, err)
	require.NotNil(t, state)
	require.Nil(t, state.LastSeen)
	require.True(t, state.CreatedAt.Equal(createdAt))
	for _, id := range []string{"a-new-post", " an-earlier-post "} {
		state, err = st.MarkSeen(ctx, first, id)
		require.NoError(t, err)
		require.Equal(t, id, *state.LastSeen)
		require.True(t, state.CreatedAt.Equal(createdAt))
		state, err = st.FindUserState(ctx, first)
		require.NoError(t, err)
		require.Equal(t, id, *state.LastSeen)
	}
	state, err = st.FindUserState(ctx, second)
	require.NoError(t, err)
	require.NotNil(t, state)
	require.Nil(t, state.LastSeen)
}
