package dynamicsecrettest

import (
	"errors"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/models"
	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/store"
)

// Folder is a folder a store can attach dynamic secrets to, with the org that owns its project.
type Folder struct {
	OrgID uuid.UUID
	ID    uuid.UUID
}

// NewDynamicSecret returns an unsaved dynamic secret in folder.
func NewDynamicSecret(folderID uuid.UUID, name string) *models.DynamicSecret {
	maxTTL := "24h"
	return models.New(models.NewInput{
		Name: name, Type: models.ProviderTotp, DefaultTTL: "1h", MaxTTL: &maxTTL, FolderID: folderID,
		EncryptedInput: []byte("ciphertext"), Metadata: []models.MetadataEntry{{Key: "team", Value: "infra"}},
	})
}

// RunStoreContract is the behaviour every store.Store must have. newFolder returns a folder the
// store can attach dynamic secrets to (real rows for Postgres, any IDs for the fake).
func RunStoreContract(t *testing.T, s store.Store, newFolder func(t *testing.T) Folder) {
	t.Helper()
	ctx := t.Context()

	t.Run("create then find by id, name and folder", func(t *testing.T) {
		folder := newFolder(t)
		ds := NewDynamicSecret(folder.ID, "db-creds")
		created, err := s.Create(ctx, folder.OrgID, ds)
		require.NoError(t, err)
		rec := created.Record()
		require.Equal(t, ds.ID(), rec.ID)
		require.False(t, rec.CreatedAt.IsZero())
		require.Equal(t, 1, rec.Version)
		require.Equal(t, models.ProviderTotp, rec.Type)
		require.Len(t, rec.Metadata, 1)
		require.Equal(t, "team", rec.Metadata[0].Key)
		require.NotEmpty(t, rec.Metadata[0].ID)

		byID, err := s.FindByID(ctx, rec.ID)
		require.NoError(t, err)
		require.Equal(t, []byte("ciphertext"), byID.EncryptedInput())
		byName, err := s.FindByName(ctx, folder.ID, "db-creds")
		require.NoError(t, err)
		require.Equal(t, rec.ID, byName.ID())
		list, err := s.ListByFolder(ctx, folder.ID)
		require.NoError(t, err)
		require.Len(t, list, 1)
	})

	t.Run("missing rows are nil without error", func(t *testing.T) {
		folder := newFolder(t)
		ds, err := s.FindByID(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, ds)
		ds, err = s.FindByName(ctx, folder.ID, "nope")
		require.NoError(t, err)
		require.Nil(t, ds)
		lease, err := s.FindLease(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, lease)
		deleted, err := s.Delete(ctx, uuid.New())
		require.NoError(t, err)
		require.Nil(t, deleted)
	})

	t.Run("name is unique per folder", func(t *testing.T) {
		folder := newFolder(t)
		_, err := s.Create(ctx, folder.OrgID, NewDynamicSecret(folder.ID, "dup"))
		require.NoError(t, err)
		_, err = s.Create(ctx, folder.OrgID, NewDynamicSecret(folder.ID, "dup"))
		require.True(t, errors.Is(err, store.ErrNameTaken), "got %v", err)
		other := newFolder(t)
		_, err = s.Create(ctx, other.OrgID, NewDynamicSecret(other.ID, "dup"))
		require.NoError(t, err)
	})

	t.Run("list is in creation order", func(t *testing.T) {
		folder := newFolder(t)
		for _, name := range []string{"b", "c", "a"} {
			_, err := s.Create(ctx, folder.OrgID, NewDynamicSecret(folder.ID, name))
			require.NoError(t, err)
		}
		list, err := s.ListByFolder(ctx, folder.ID)
		require.NoError(t, err)
		require.Equal(t, []string{"b", "c", "a"}, []string{list[0].Name(), list[1].Name(), list[2].Name()})
	})

	t.Run("save writes settings and status, metadata is replaced separately", func(t *testing.T) {
		folder := newFolder(t)
		created, err := s.Create(ctx, folder.OrgID, NewDynamicSecret(folder.ID, "edit-me"))
		require.NoError(t, err)
		created.MarkDeletionFailed("boom")
		name, ttl := "renamed", "2h"
		created.Apply(models.Change{Name: &name, DefaultTTL: &ttl, ClearMaxTTL: true, EncryptedInput: []byte("new")})
		saved, err := s.Save(ctx, created)
		require.NoError(t, err)
		rec := saved.Record()
		require.Equal(t, "renamed", rec.Name)
		require.Equal(t, "2h", rec.DefaultTTL)
		require.Nil(t, rec.MaxTTL)
		require.Nil(t, rec.Status)
		require.Equal(t, "boom", *rec.StatusDetails)
		require.Equal(t, []byte("new"), rec.EncryptedInput)
		require.Len(t, rec.Metadata, 1)

		require.NoError(t, s.ReplaceMetadata(ctx, folder.OrgID, rec.ID, []models.MetadataEntry{{Key: "a", Value: "1"}, {Key: "b", Value: ""}}))
		found, err := s.FindByID(ctx, rec.ID)
		require.NoError(t, err)
		require.Len(t, found.Metadata(), 2)

		missing, err := s.Save(ctx, NewDynamicSecret(folder.ID, "ghost"))
		require.NoError(t, err)
		require.Nil(t, missing)
	})

	t.Run("revocation failing flag flips once", func(t *testing.T) {
		folder := newFolder(t)
		created, err := s.Create(ctx, folder.OrgID, NewDynamicSecret(folder.ID, "flag"))
		require.NoError(t, err)
		flipped, err := s.SetRevocationFailing(ctx, created.ID(), true)
		require.NoError(t, err)
		require.True(t, flipped)
		flipped, err = s.SetRevocationFailing(ctx, created.ID(), true)
		require.NoError(t, err)
		require.False(t, flipped)
		flipped, err = s.SetRevocationFailing(ctx, created.ID(), false)
		require.NoError(t, err)
		require.True(t, flipped)
	})

	t.Run("lease lifecycle", func(t *testing.T) {
		folder := newFolder(t)
		ds, err := s.Create(ctx, folder.OrgID, NewDynamicSecret(folder.ID, "leased"))
		require.NoError(t, err)
		expireAt := time.Now().Add(time.Hour).UTC().Truncate(time.Millisecond)
		lease, err := s.CreateLease(ctx, models.NewLease(ds.ID(), "user-1", expireAt, []byte(`{"namespace":"ns"}`), []byte("data")))
		require.NoError(t, err)
		require.Equal(t, 1, lease.Record().Version)
		require.True(t, lease.ExpireAt().Equal(expireAt))
		require.JSONEq(t, `{"namespace":"ns"}`, string(lease.Config()))
		_, err = s.CreateLease(ctx, models.NewLease(ds.ID(), "user-2", expireAt, nil, nil))
		require.NoError(t, err)

		count, err := s.CountLeases(ctx, ds.ID())
		require.NoError(t, err)
		require.Equal(t, 2, count)
		leases, err := s.ListLeases(ctx, ds.ID())
		require.NoError(t, err)
		require.Len(t, leases, 2)

		renewed := expireAt.Add(time.Hour)
		lease.Renew(renewed, "user-1b")
		lease.MarkRevocationFailed("nope")
		saved, err := s.SaveLease(ctx, lease)
		require.NoError(t, err)
		require.True(t, saved.ExpireAt().Equal(renewed))
		require.Equal(t, "user-1b", saved.ExternalEntityID())
		require.Equal(t, models.LeaseStatusFailedDeletion, *saved.Status())

		deleted, err := s.DeleteLease(ctx, lease.ID())
		require.NoError(t, err)
		require.Equal(t, lease.ID(), deleted.ID())
		gone, err := s.FindLease(ctx, lease.ID())
		require.NoError(t, err)
		require.Nil(t, gone)

		_, err = s.Delete(ctx, ds.ID())
		require.NoError(t, err)
		count, err = s.CountLeases(ctx, ds.ID())
		require.NoError(t, err)
		require.Zero(t, count, "deleting a dynamic secret removes its leases")
	})
}
