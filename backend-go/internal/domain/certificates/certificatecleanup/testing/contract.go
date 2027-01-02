package certificatecleanuptest

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/models"
	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/store"
)

func ptr[T any](v T) *T { return &v }

// RunStoreContract is the behaviour every store.Store must have. newProject returns a fresh project ID.
func RunStoreContract(t *testing.T, s store.Store, newProject func(t *testing.T) string) {
	t.Helper()
	ctx := t.Context()

	t.Run("absent config is nil without an error", func(t *testing.T) {
		got, err := s.FindByProjectID(ctx, newProject(t))
		require.NoError(t, err)
		require.Nil(t, got)
	})

	t.Run("creates with defaults and updates settings", func(t *testing.T) {
		projectID := newProject(t)
		created, err := s.Create(ctx, models.NewConfig(projectID, models.Settings{IsEnabled: ptr(true)}))
		require.NoError(t, err)
		r := created.Record()
		require.True(t, r.IsEnabled)
		require.Equal(t, models.DefaultRetentionDays, r.PostExpiryRetentionDays)
		require.True(t, r.SkipCertsWithActiveSyncs)
		require.Zero(t, r.LastRunCertsDeleted)
		require.Nil(t, r.LastRunAt)

		locked, err := s.FindByProjectIDForUpdate(ctx, projectID)
		require.NoError(t, err)
		locked.Apply(models.Settings{PostExpiryRetentionDays: ptr(10), SkipCertsWithActiveSyncs: ptr(false)})
		updated, err := s.UpdateSettings(ctx, locked)
		require.NoError(t, err)
		require.Equal(t, 10, updated.Record().PostExpiryRetentionDays)
		require.False(t, updated.Record().SkipCertsWithActiveSyncs)
		require.True(t, updated.Record().IsEnabled)

		got, err := s.FindByProjectID(ctx, projectID)
		require.NoError(t, err)
		require.Equal(t, updated.Record().ID, got.Record().ID)
		require.Equal(t, 10, got.Record().PostExpiryRetentionDays)
	})
}
