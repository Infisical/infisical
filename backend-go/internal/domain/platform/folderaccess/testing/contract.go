package folderaccesstest

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/store"
)

func RunStoreContract(t *testing.T, st store.Store, project string, folder models.Folder, user, identity uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	resolved, err := st.FindFolder(ctx, project, folder.Environment, folder.Path)
	require.NoError(t, err)
	require.Equal(t, &folder, resolved)
	missing, err := st.FindFolder(ctx, project, folder.Environment, folder.Path+"/missing")
	require.NoError(t, err)
	require.Nil(t, missing)
	for _, holder := range []access.Actor{{ID: user, Kind: access.ActorUser}, {ID: identity, Kind: access.ActorIdentity}} {
		empty, err := st.ListGrants(ctx, project, holder)
		require.NoError(t, err)
		require.Empty(t, empty)
		g, err := st.Insert(ctx, models.RestoreGrant(models.GrantRecord{Name: "grant", Holder: holder, ProjectID: project, Folder: folder, Role: models.Read}))
		require.NoError(t, err)
		require.NotEqual(t, uuid.Nil, g.Record().ID)
		locked, err := st.LockGrant(ctx, project, folder.ID, holder)
		require.NoError(t, err)
		require.Equal(t, g.Record().ID, locked.Record().ID)
		_, err = st.Insert(ctx, g)
		require.ErrorIs(t, err, store.ErrDuplicate)
		role, recursive := models.Manage, true
		start := time.Now().UTC().Truncate(time.Second)
		modified, err := g.Change(models.Changes{Role: &role, Recursive: &recursive, ChangeWindow: true, Window: &models.Window{Range: "1h", Start: start, End: start.Add(time.Hour)}})
		require.NoError(t, err)
		saved, err := st.Save(ctx, modified)
		require.NoError(t, err)
		require.Equal(t, role, saved.Record().Role)
		require.True(t, saved.Record().Recursive)
		require.Equal(t, start.Unix(), saved.Record().Window.Start.Unix())
		listed, err := st.ListGrants(ctx, project, holder)
		require.NoError(t, err)
		require.Len(t, listed, 1)
		require.Equal(t, saved.Record().ID, listed[0].Record().ID)
		require.Equal(t, folder, listed[0].Record().Folder)
		require.NoError(t, st.BumpFolderVersion(ctx, project))
		require.NoError(t, st.Delete(ctx, saved))
	}
}
