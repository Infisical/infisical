package useraccounttest

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/domain/platform/useraccount/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// ContractUser is the account RunStoreContract expects to exist under the id it is given.
func ContractUser(id string) (models.Record, models.KeyMaterial) {
	email, hash, publicKey := "contract-"+id+"@example.com", "stored-hash", "public-key"
	return models.Record{
			ID: id, Email: &email, Username: email, HashedPassword: &hash,
			AuthMethods: []models.AuthMethod{models.AuthMethodEmail, models.AuthMethodGoogle},
		},
		models.KeyMaterial{PublicKey: &publicKey}
}

// RunStoreContract checks the behavior every store.Store shares, on the stored ContractUser(userID).
func RunStoreContract(t *testing.T, s store.Store, userID string) {
	ctx := context.Background()

	t.Run("returns nil for a user that does not exist", func(t *testing.T) {
		user, err := s.FindByID(ctx, uuid.NewString(), pgtx.Primary)
		require.NoError(t, err)
		require.Nil(t, user)
		profile, err := s.FindProfile(ctx, uuid.NewString())
		require.NoError(t, err)
		require.Nil(t, profile)
		saved, err := s.SaveName(ctx, models.Restore(models.Record{ID: uuid.NewString()}))
		require.NoError(t, err)
		require.Nil(t, saved)
	})

	t.Run("a profile carries the key material and never the password hash", func(t *testing.T) {
		profile, err := s.FindProfile(ctx, userID)
		require.NoError(t, err)
		require.Equal(t, userID, profile.User.ID)
		require.Nil(t, profile.User.HashedPassword)
		require.Equal(t, "public-key", *profile.Keys.PublicKey)
		require.Nil(t, profile.Keys.EncryptedPrivateKey)
	})

	t.Run("saving the name leaves the other columns alone", func(t *testing.T) {
		user, err := s.FindByID(ctx, userID, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, "stored-hash", *user.Record().HashedPassword)
		user.Rename("Ada", "Lovelace")
		require.NoError(t, user.ChangeAuthMethods([]models.AuthMethod{models.AuthMethodGitHub}))

		saved, err := s.SaveName(ctx, user)
		require.NoError(t, err)
		require.Equal(t, "Ada", *saved.Record().FirstName)
		require.Equal(t, "Lovelace", *saved.Record().LastName)
		require.Equal(t, []models.AuthMethod{models.AuthMethodEmail, models.AuthMethodGoogle}, saved.Record().AuthMethods)
		require.Equal(t, "stored-hash", *saved.Record().HashedPassword)
	})

	t.Run("saving auth methods clears the password only when email sign-in was dropped", func(t *testing.T) {
		user, err := s.FindByID(ctx, userID, pgtx.Primary)
		require.NoError(t, err)
		require.NoError(t, user.ChangeAuthMethods([]models.AuthMethod{models.AuthMethodEmail, models.AuthMethodGitHub}))
		saved, err := s.SaveAuthMethods(ctx, user)
		require.NoError(t, err)
		require.Equal(t, []models.AuthMethod{models.AuthMethodEmail, models.AuthMethodGitHub}, saved.Record().AuthMethods)
		require.Equal(t, "stored-hash", *saved.Record().HashedPassword)

		require.NoError(t, saved.ChangeAuthMethods([]models.AuthMethod{models.AuthMethodGitHub}))
		saved, err = s.SaveAuthMethods(ctx, saved)
		require.NoError(t, err)
		require.Equal(t, []models.AuthMethod{models.AuthMethodGitHub}, saved.Record().AuthMethods)
		require.Nil(t, saved.Record().HashedPassword)
		require.Equal(t, "Ada", *saved.Record().FirstName)
	})
}
