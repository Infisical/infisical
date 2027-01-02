package incidentcontactstest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/incidentcontacts/models"
	"github.com/infisical/api/internal/domain/platform/incidentcontacts/store"
)

// Fixtures create the organizations a store's contacts belong to.
type Fixtures struct {
	NewOrg    func(t *testing.T) uuid.UUID
	NewSubOrg func(t *testing.T, rootOrgID uuid.UUID) uuid.UUID
}

func insert(t *testing.T, s store.Store, orgID uuid.UUID, email string) *models.Contact {
	t.Helper()
	contact, err := models.New(orgID, email, time.Now().UTC().Truncate(time.Millisecond))
	require.NoError(t, err)
	stored, err := s.Insert(context.Background(), contact)
	require.NoError(t, err)
	return stored
}

// RunStoreContract is what every incident contact store must do, in memory or on Postgres.
func RunStoreContract(t *testing.T, s store.Store, fx Fixtures) {
	ctx := context.Background()

	t.Run("stores a contact and lists it for its organization only", func(t *testing.T) {
		orgID, otherOrgID := fx.NewOrg(t), fx.NewOrg(t)

		stored := insert(t, s, orgID, "security@example.com")
		insert(t, s, otherOrgID, "other@example.com")

		listed, err := s.ListByOrg(ctx, orgID)
		require.NoError(t, err)
		require.Len(t, listed, 1)
		require.Equal(t, stored.Record().ID, listed[0].ID())
		require.Equal(t, "security@example.com", listed[0].Email())
		require.WithinDuration(t, stored.Record().CreatedAt, listed[0].Record().CreatedAt, time.Millisecond)
	})

	t.Run("finds a contact by its address within the organization", func(t *testing.T) {
		orgID, otherOrgID := fx.NewOrg(t), fx.NewOrg(t)
		insert(t, s, orgID, "security@example.com")

		found, err := s.FindByEmail(ctx, orgID, "security@example.com")
		require.NoError(t, err)
		require.NotNil(t, found)
		elsewhere, err := s.FindByEmail(ctx, otherOrgID, "security@example.com")
		require.NoError(t, err)
		require.Nil(t, elsewhere)
	})

	t.Run("counts a root organization's contacts with its sub-organizations'", func(t *testing.T) {
		rootOrgID := fx.NewOrg(t)
		subOrgID := fx.NewSubOrg(t, rootOrgID)
		insert(t, s, rootOrgID, "root@example.com")
		insert(t, s, subOrgID, "sub@example.com")
		insert(t, s, fx.NewOrg(t), "unrelated@example.com")

		count, err := s.CountInOrgTree(ctx, rootOrgID)

		require.NoError(t, err)
		require.Equal(t, 2, count)
	})

	t.Run("deletes a contact only through its own organization", func(t *testing.T) {
		orgID, otherOrgID := fx.NewOrg(t), fx.NewOrg(t)
		stored := insert(t, s, orgID, "security@example.com")

		refused, err := s.Delete(ctx, otherOrgID, stored.ID())
		require.NoError(t, err)
		require.Nil(t, refused)
		listed, err := s.ListByOrg(ctx, orgID)
		require.NoError(t, err)
		require.Len(t, listed, 1)

		deleted, err := s.Delete(ctx, orgID, stored.ID())
		require.NoError(t, err)
		require.Equal(t, stored.ID(), deleted.ID())
		listed, err = s.ListByOrg(ctx, orgID)
		require.NoError(t, err)
		require.Empty(t, listed)
	})
}
