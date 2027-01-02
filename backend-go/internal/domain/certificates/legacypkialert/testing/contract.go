package legacypkialerttest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/legacypkialert/models"
	"github.com/infisical/api/internal/domain/certificates/legacypkialert/store"
)

// Seeder creates the project and PKI collection an alert belongs to.
type Seeder interface {
	NewCollection(t *testing.T) (projectID string, collectionID uuid.UUID)
}

func RunStoreContract(t *testing.T, s store.Store, seed Seeder) {
	t.Helper()

	t.Run("missing alert is nil everywhere", func(t *testing.T) {
		id := uuid.New()
		got, err := s.FindByID(t.Context(), id)
		require.NoError(t, err)
		require.Nil(t, got)
		name := "x"
		got, err = s.Update(t.Context(), id, models.Changes{Name: &name})
		require.NoError(t, err)
		require.Nil(t, got)
		got, err = s.Delete(t.Context(), id)
		require.NoError(t, err)
		require.Nil(t, got)
	})

	t.Run("create, update some fields, delete", func(t *testing.T) {
		project, collection := seed.NewCollection(t)
		created, err := s.Create(t.Context(), models.Alert{
			ProjectID: project, CollectionID: collection, Name: "expiry", AlertBeforeDays: 30,
			RecipientEmails: models.JoinRecipients([]string{"a@example.com", "b@example.com"}),
		})
		require.NoError(t, err)
		require.NotEqual(t, uuid.Nil, created.ID)
		require.Equal(t, "a@example.com,b@example.com", created.RecipientEmails)

		days := 7
		updated, err := s.Update(t.Context(), created.ID, models.Changes{AlertBeforeDays: &days, Emails: []string{"c@example.com"}})
		require.NoError(t, err)
		require.Equal(t, "expiry", updated.Name)
		require.Equal(t, 7, updated.AlertBeforeDays)
		require.Equal(t, collection, updated.CollectionID)
		require.Equal(t, "c@example.com", updated.RecipientEmails)

		found, err := s.FindByID(t.Context(), created.ID)
		require.NoError(t, err)
		require.Equal(t, 7, found.AlertBeforeDays)

		deleted, err := s.Delete(t.Context(), created.ID)
		require.NoError(t, err)
		require.Equal(t, created.ID, deleted.ID)
		gone, err := s.FindByID(t.Context(), created.ID)
		require.NoError(t, err)
		require.Nil(t, gone)
	})
}
