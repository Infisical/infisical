package suborgtest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/suborg/models"
	"github.com/infisical/api/internal/domain/platform/suborg/store"
)

func RunStoreContract(t *testing.T, st store.Store, root uuid.UUID, actor accesscontrol.Actor) {
	ctx := t.Context()
	org := models.New("Sub org", "sub-org", root, root, time.Now())
	require.NoError(t, st.Create(ctx, org))
	require.Error(t, st.Create(ctx, org))
	has, err := st.HasMember(ctx, org.ID, actor)
	require.NoError(t, err)
	require.False(t, has)
	require.NoError(t, st.AddMember(ctx, org.ID, actor, "admin"))
	require.ErrorContains(t, st.AddMember(ctx, org.ID, actor, "member"), "You are already a member")
	deleted, err := st.Delete(ctx, uuid.New(), org.ID)
	require.NoError(t, err)
	require.False(t, deleted)
	has, err = st.HasMember(ctx, org.ID, actor)
	require.NoError(t, err)
	require.True(t, has)
	deleted, err = st.Delete(ctx, root, org.ID)
	require.NoError(t, err)
	require.True(t, deleted)
	has, err = st.HasMember(ctx, org.ID, actor)
	require.NoError(t, err)
	require.False(t, has)
	deleted, err = st.Delete(ctx, root, org.ID)
	require.NoError(t, err)
	require.False(t, deleted)
}
