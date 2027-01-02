package foldercommittest

import (
	"context"
	"encoding/json"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/store"
)

// Env is an environment with its root folder.
type Env struct {
	ProjectID string
	EnvID     uuid.UUID
	RootID    uuid.UUID
}

// Fixtures seed the tables other domains own, for one store implementation.
type Fixtures struct {
	NewEnv func(t *testing.T) Env
	// AddFolder creates a folder under parentID with its first version and returns both ids.
	AddFolder func(t *testing.T, env Env, parentID uuid.UUID, name string) (folderID, versionID uuid.UUID)
	// AddSecretVersion stores version n of secretID (a new secret when uuid.Nil) in the folder.
	AddSecretVersion func(t *testing.T, folderID, secretID uuid.UUID, key string, n int, shared bool) (uuid.UUID, uuid.UUID)
}

// RunStoreContract checks the behaviour every Store implementation must share.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()
	commit := func(t *testing.T, env Env, folderID uuid.UUID, changes ...models.Change) *models.Commit {
		t.Helper()
		message := "test"
		c, err := s.InsertCommit(ctx, store.NewCommit{Actor: models.Actor{Type: "user", ID: uuid.NewString(), Name: "alice"},
			Message: &message, FolderID: folderID, EnvID: env.EnvID})
		require.NoError(t, err)
		require.NoError(t, s.InsertChanges(ctx, c.ID, changes))
		return c
	}

	t.Run("folders", func(t *testing.T) {
		env := fx.NewEnv(t)
		child, _ := fx.AddFolder(t, env, env.RootID, "api")
		got, err := s.FindFolder(ctx, child)
		require.NoError(t, err)
		require.Equal(t, "api", got.Name)
		require.Equal(t, env.RootID, *got.ParentID)
		require.Equal(t, env.ProjectID, got.ProjectID)
		missing, err := s.FindFolder(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, missing)

		all, err := s.EnvFolders(ctx, env.EnvID)
		require.NoError(t, err)
		require.Len(t, all, 2)

		name, err := s.LatestFolderVersionName(ctx, child)
		require.NoError(t, err)
		require.Equal(t, "api", *name)
		none, err := s.LatestFolderVersionName(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, none)
	})

	t.Run("commits are found, counted and replayed in order", func(t *testing.T) {
		env := fx.NewEnv(t)
		_, secretV1 := fx.AddSecretVersion(t, env.RootID, uuid.Nil, "A", 1, true)
		_, personal := fx.AddSecretVersion(t, env.RootID, uuid.Nil, "P", 1, false)
		child, childV1 := fx.AddFolder(t, env, env.RootID, "api")

		first := commit(t, env, env.RootID, models.AddSecret(secretV1, false), models.AddSecret(personal, false))
		second := commit(t, env, env.RootID, models.AddFolder(childV1, false))
		third := commit(t, env, env.RootID, models.DeleteSecret(secretV1))
		inChild := commit(t, env, child)

		found, err := s.FindCommit(ctx, first.ID)
		require.NoError(t, err)
		require.Equal(t, first.CommitID, found.CommitID)
		var metadata struct{ Name string }
		require.NoError(t, json.Unmarshal(found.ActorMetadata, &metadata))
		require.Equal(t, "alice", metadata.Name)
		latest, err := s.LatestCommit(ctx, env.RootID)
		require.NoError(t, err)
		require.Equal(t, third.ID, latest.ID)
		envLatest, err := s.LatestEnvCommit(ctx, env.EnvID)
		require.NoError(t, err)
		require.Equal(t, inChild.ID, envLatest.ID)
		several, err := s.LatestCommitsOf(ctx, []uuid.UUID{env.RootID, child, uuid.New()})
		require.NoError(t, err)
		require.ElementsMatch(t, []uuid.UUID{third.ID, inChild.ID}, []uuid.UUID{several[0].ID, several[1].ID})

		n, err := s.CountCommitsAfter(ctx, env.RootID, first.CommitID)
		require.NoError(t, err)
		require.Equal(t, 2, n)
		n, err = s.CountEnvCommitsAfter(ctx, env.EnvID, first.CommitID)
		require.NoError(t, err)
		require.Equal(t, 3, n)

		replay, err := s.ReplayChanges(ctx, env.RootID, 0, second.CommitID)
		require.NoError(t, err)
		require.Len(t, replay, 2)
		require.Len(t, replay[0], 1, "personal versions are not part of the history")
		require.Equal(t, models.ResourceChange{Type: models.ChangeAdd, Resource: models.Resource{Kind: models.ResourceSecret,
			ID: replay[0][0].Resource.ID, VersionID: secretV1, Name: "A", Version: 1}}, replay[0][0])
		require.Equal(t, models.Resource{Kind: models.ResourceFolder, ID: child, VersionID: childV1, Name: "api", Version: 1}, replay[1][0].Resource)

		scoped, err := s.FindProjectCommit(ctx, first.ID, env.ProjectID)
		require.NoError(t, err)
		require.Equal(t, first.ID, scoped.ID)
		other, err := s.FindProjectCommit(ctx, first.ID, uuid.NewString())
		require.NoError(t, err)
		require.Nil(t, other)
		latestScoped, err := s.LatestProjectCommit(ctx, env.RootID, env.ProjectID)
		require.NoError(t, err)
		require.Equal(t, third.ID, latestScoped.ID)

		missing, err := s.FindCommit(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, missing)
	})

	t.Run("checkpoints hold the latest shared versions", func(t *testing.T) {
		env := fx.NewEnv(t)
		secretID, _ := fx.AddSecretVersion(t, env.RootID, uuid.Nil, "A", 1, true)
		_, v2 := fx.AddSecretVersion(t, env.RootID, secretID, "A", 2, true)
		fx.AddSecretVersion(t, env.RootID, uuid.Nil, "P", 1, false)
		_, childV1 := fx.AddFolder(t, env, env.RootID, "api")

		current, err := s.CurrentResources(ctx, env.RootID)
		require.NoError(t, err)
		require.ElementsMatch(t, []store.CurrentResource{{FolderVersionID: &childV1}, {SecretVersionID: &v2}}, current)

		first := commit(t, env, env.RootID)
		require.NoError(t, s.InsertCheckpoint(ctx, first.ID, current))
		second := commit(t, env, env.RootID)
		require.NoError(t, s.InsertCheckpoint(ctx, second.ID, nil))

		latest, err := s.LatestCheckpoint(ctx, env.RootID)
		require.NoError(t, err)
		require.Equal(t, second.ID, latest.FolderCommitID)
		nearest, err := s.NearestCheckpoint(ctx, env.RootID, second.CommitID-1)
		require.NoError(t, err)
		require.Equal(t, first.ID, nearest.FolderCommitID)
		require.Equal(t, first.CommitID, nearest.CommitNumber)
		none, err := s.NearestCheckpoint(ctx, env.RootID, first.CommitID-1)
		require.NoError(t, err)
		require.Nil(t, none)

		resources, err := s.CheckpointResources(ctx, nearest.ID)
		require.NoError(t, err)
		require.Len(t, resources, 2)
		for _, r := range resources {
			require.True(t, r.VersionIsText)
		}

		require.NoError(t, s.InsertTreeCheckpoint(ctx, second.ID, []store.TreeEntry{{FolderID: env.RootID, FolderCommitID: second.ID}}))
		tree, err := s.LatestTreeCheckpoint(ctx, env.EnvID)
		require.NoError(t, err)
		require.Equal(t, second.ID, tree.FolderCommitID)
		require.Equal(t, second.CommitID, tree.CommitNumber)
	})

	t.Run("secret version and the one before it", func(t *testing.T) {
		env := fx.NewEnv(t)
		secretID, v1 := fx.AddSecretVersion(t, env.RootID, uuid.Nil, "A", 1, true)
		_, v2 := fx.AddSecretVersion(t, env.RootID, secretID, "B", 2, true)
		current, previous, err := s.SecretVersionAndPrevious(ctx, v2)
		require.NoError(t, err)
		require.Equal(t, "B", current.Key)
		require.Equal(t, v1, previous.ID)
		require.Equal(t, secretID, previous.SecretID)
		current, previous, err = s.SecretVersionAndPrevious(ctx, v1)
		require.NoError(t, err)
		require.Equal(t, v1, current.ID)
		require.Nil(t, previous)
	})
}
