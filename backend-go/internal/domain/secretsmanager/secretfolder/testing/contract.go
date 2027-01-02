package secretfoldertest

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/store"
)

// NewEnv creates an environment with its root folder and returns both ids.
type NewEnv func(t *testing.T) (envID, rootID uuid.UUID)

func create(t *testing.T, s store.Store, envID, parentID uuid.UUID, name string) *models.Folder {
	t.Helper()
	f, err := models.New(models.NewInput{Name: name, EnvID: envID, ParentID: parentID})
	require.NoError(t, err)
	created, err := s.Create(context.Background(), f)
	require.NoError(t, err)
	return created
}

// RunStoreContract checks the behaviour every Store implementation must share.
func RunStoreContract(t *testing.T, s store.Store, newEnv NewEnv) {
	ctx := context.Background()

	t.Run("create, find and list children", func(t *testing.T) {
		envID, rootID := newEnv(t)
		b := create(t, s, envID, rootID, "beta")
		a := create(t, s, envID, rootID, "alpha")
		require.Equal(t, 1, *a.Record().Version)

		got, err := s.FindByID(ctx, a.ID())
		require.NoError(t, err)
		require.Equal(t, "alpha", got.Name())
		require.Equal(t, rootID, *got.ParentID())

		byName, err := s.FindChildByName(ctx, envID, rootID, "beta", false)
		require.NoError(t, err)
		require.Equal(t, b.ID(), byName.ID())

		byID, err := s.FindChildByID(ctx, envID, rootID, a.ID())
		require.NoError(t, err)
		require.Equal(t, a.ID(), byID.ID())

		children, err := s.ListChildren(ctx, envID, rootID, false)
		require.NoError(t, err)
		require.Len(t, children, 2)
		require.Equal(t, "alpha", children[0].Name())
		desc, err := s.ListChildren(ctx, envID, rootID, true)
		require.NoError(t, err)
		require.Equal(t, "beta", desc[0].Name())

		all, err := s.ListByEnv(ctx, envID)
		require.NoError(t, err)
		require.Len(t, all, 3)
		tree := models.NewTree(all)
		require.Equal(t, rootID, tree.Root().ID())
		p, err := tree.Path(b.ID())
		require.NoError(t, err)
		require.Equal(t, "/beta", p)

		count, err := s.CountByEnv(ctx, envID)
		require.NoError(t, err)
		require.Equal(t, 2, count)

		has, err := s.HasChildren(ctx, rootID)
		require.NoError(t, err)
		require.True(t, has)
		has, err = s.HasChildren(ctx, a.ID())
		require.NoError(t, err)
		require.False(t, has)
	})

	t.Run("missing rows return nil", func(t *testing.T) {
		envID, rootID := newEnv(t)
		got, err := s.FindByID(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, got)
		got, err = s.FindChildByName(ctx, envID, rootID, "nope", true)
		require.NoError(t, err)
		require.Nil(t, got)
		got, err = s.FindChildByID(ctx, envID, rootID, uuid.New())
		require.NoError(t, err)
		require.Nil(t, got)
		got, err = s.Delete(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, got)
		v, err := s.LatestVersionID(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, v)
	})

	t.Run("save increments version, delete removes", func(t *testing.T) {
		envID, rootID := newEnv(t)
		f := create(t, s, envID, rootID, "app")
		first, err := s.CreateVersion(ctx, f)
		require.NoError(t, err)
		latest, err := s.LatestVersionID(ctx, f.ID())
		require.NoError(t, err)
		require.Equal(t, first, *latest)

		desc := "backend"
		f.Rename("api")
		f.Describe(&desc)
		saved, err := s.Save(ctx, f)
		require.NoError(t, err)
		require.Equal(t, "api", saved.Name())
		require.Equal(t, "backend", *saved.Description())
		require.Equal(t, 2, *saved.Record().Version)
		second, err := s.CreateVersion(ctx, saved)
		require.NoError(t, err)
		latest, err = s.LatestVersionID(ctx, f.ID())
		require.NoError(t, err)
		require.Equal(t, second, *latest)

		_, err = s.CreateCommit(ctx, models.Commit{
			Actor: models.CommitActor{Type: "user", ID: uuid.NewString()}, Message: "Folder updated",
			FolderID: rootID, EnvID: envID, Changes: []models.Change{{Type: models.ChangeAdd, FolderVersionID: second, IsUpdate: true}},
		})
		require.NoError(t, err)

		deleted, err := s.Delete(ctx, f.ID())
		require.NoError(t, err)
		require.Equal(t, f.ID(), deleted.ID())
		got, err := s.FindByID(ctx, f.ID())
		require.NoError(t, err)
		require.Nil(t, got)
	})
}
