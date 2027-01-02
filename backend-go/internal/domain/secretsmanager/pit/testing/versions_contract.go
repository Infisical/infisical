package pittest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/pit/models"
	"github.com/infisical/api/internal/domain/secretsmanager/pit/store"
)

func runVersionContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()

	t.Run("FindSecret reads tags and project", func(t *testing.T) {
		seed := fx.Versions(t)
		sec, err := s.FindSecret(ctx, seed.SecretID)
		require.NoError(t, err)
		require.NotNil(t, sec)
		require.Equal(t, seed.FolderID, sec.FolderID)
		require.Equal(t, &seed.ProjectID, sec.ProjectID)
		require.Equal(t, []string{"prod"}, sec.TagSlugs)
		missing, err := s.FindSecret(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, missing)
	})

	t.Run("ListSecretVersions pages newest first", func(t *testing.T) {
		seed := fx.Versions(t)
		all, err := s.ListSecretVersions(ctx, seed.SecretID, 0, 0)
		require.NoError(t, err)
		require.Len(t, all, 3)
		require.Equal(t, []int{3, 2, 1}, []int{all[0].Version, all[1].Version, all[2].Version})
		require.Equal(t, []string{"prod"}, all[1].TagSlugs)
		page, err := s.ListSecretVersions(ctx, seed.SecretID, 1, 1)
		require.NoError(t, err)
		require.Len(t, page, 1)
		require.Equal(t, 2, page[0].Version)
	})

	t.Run("FindVersion and LatestVersion", func(t *testing.T) {
		seed := fx.Versions(t)
		v, err := s.FindVersion(ctx, seed.Versions[0])
		require.NoError(t, err)
		require.NotNil(t, v)
		require.Equal(t, 1, v.Version)
		require.Equal(t, &seed.ProjectID, v.ProjectID)
		missing, err := s.FindVersion(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, missing)
		latest, err := s.LatestVersion(ctx, seed.FolderID, seed.SecretID)
		require.NoError(t, err)
		require.Equal(t, 3, *latest)
		other, err := s.LatestVersion(ctx, uuid.New(), seed.SecretID)
		require.NoError(t, err)
		require.Nil(t, other)
	})

	t.Run("RedactVersion and its replicas", func(t *testing.T) {
		seed := fx.Versions(t)
		userID := seed.UserID
		r := models.Redaction{EncryptedValue: []byte("empty"), At: time.Now().UTC(), ByUserID: userID}
		v, err := s.RedactVersion(ctx, seed.Versions[0], r)
		require.NoError(t, err)
		require.True(t, v.IsRedacted)
		require.Equal(t, &userID, v.RedactedByUserID)
		require.Nil(t, v.SecretValueBlindIndex)

		children, err := s.ChildVersions(ctx, []uuid.UUID{seed.Versions[0]})
		require.NoError(t, err)
		require.Equal(t, []models.ChildVersion{{ID: seed.Replica}}, children)
		require.NoError(t, s.RedactVersions(ctx, []uuid.UUID{seed.Replica}, r))
		children, err = s.ChildVersions(ctx, []uuid.UUID{seed.Versions[0]})
		require.NoError(t, err)
		require.True(t, children[0].IsRedacted)

		untouched, err := s.FindVersion(ctx, seed.Versions[1])
		require.NoError(t, err)
		require.False(t, untouched.IsRedacted)
	})
}
