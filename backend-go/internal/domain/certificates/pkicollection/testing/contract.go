package pkicollectiontest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/pkicollection/models"
	"github.com/infisical/api/internal/domain/certificates/pkicollection/store"
)

// Fixtures is a project with one CA and two certificates the store may reference.
type Fixtures struct {
	ProjectID string
	CAID      uuid.UUID
	CertIDs   [2]uuid.UUID
}

func RunStoreContract(t *testing.T, s store.Store, fixtures func(t *testing.T) Fixtures) {
	t.Run("collection lifecycle", func(t *testing.T) {
		fx := fixtures(t)
		ctx := t.Context()
		c, err := models.NewCollection(fx.ProjectID, "web", "")
		require.NoError(t, err)
		created, err := s.Create(ctx, c)
		require.NoError(t, err)
		require.NotEqual(t, uuid.Nil, created.ID())
		require.Equal(t, "web", created.Name())

		found, err := s.FindByID(ctx, created.ID())
		require.NoError(t, err)
		require.Equal(t, fx.ProjectID, found.ProjectID())

		desc := "public endpoints"
		found.Edit(nil, &desc)
		updated, err := s.Update(ctx, found)
		require.NoError(t, err)
		require.Equal(t, "web", updated.Name())
		require.Equal(t, desc, updated.Description())

		require.NoError(t, s.Delete(ctx, created.ID()))
		gone, err := s.FindByID(ctx, created.ID())
		require.NoError(t, err)
		require.Nil(t, gone)
	})

	t.Run("missing rows are nil", func(t *testing.T) {
		ctx := t.Context()
		c, err := s.FindByID(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, c)
		it, err := s.FindItem(ctx, uuid.New(), uuid.New())
		require.NoError(t, err)
		require.Nil(t, it)
	})

	t.Run("items", func(t *testing.T) {
		fx := fixtures(t)
		ctx := t.Context()
		c, err := models.NewCollection(fx.ProjectID, "items", "")
		require.NoError(t, err)
		col, err := s.Create(ctx, c)
		require.NoError(t, err)

		add := func(itemType models.ItemType, id uuid.UUID) *models.Item {
			it, err := models.NewItem(col.ID(), itemType, id)
			require.NoError(t, err)
			created, err := s.CreateItem(ctx, it)
			require.NoError(t, err)
			return created
		}
		caItem := add(models.ItemTypeCA, fx.CAID)
		add(models.ItemTypeCertificate, fx.CertIDs[0])
		newest := add(models.ItemTypeCertificate, fx.CertIDs[1])
		require.Equal(t, models.ItemTypeCA, caItem.Type())
		require.Equal(t, fx.CAID, caItem.ItemID())

		found, err := s.FindItemFor(ctx, col.ID(), models.ItemTypeCertificate, fx.CertIDs[0])
		require.NoError(t, err)
		require.Equal(t, fx.CertIDs[0], found.ItemID())
		none, err := s.FindItemFor(ctx, col.ID(), models.ItemTypeCA, fx.CertIDs[0])
		require.NoError(t, err)
		require.Nil(t, none)

		all, err := s.ListItems(ctx, col.ID(), store.ItemFilter{})
		require.NoError(t, err)
		require.Len(t, all, 3)
		require.Equal(t, newest.ID(), all[0].Item.ID())

		certType := models.ItemTypeCertificate
		certs, err := s.ListItems(ctx, col.ID(), store.ItemFilter{Type: &certType, Offset: 1, Limit: 5})
		require.NoError(t, err)
		require.Len(t, certs, 1)
		require.Equal(t, fx.CertIDs[0], certs[0].Item.ItemID())

		n, err := s.CountItems(ctx, col.ID())
		require.NoError(t, err)
		require.Equal(t, 3, n)

		other, err := s.FindItem(ctx, uuid.New(), caItem.ID())
		require.NoError(t, err)
		require.Nil(t, other)

		require.NoError(t, s.DeleteItem(ctx, caItem.ID()))
		n, err = s.CountItems(ctx, col.ID())
		require.NoError(t, err)
		require.Equal(t, 2, n)
	})
}
