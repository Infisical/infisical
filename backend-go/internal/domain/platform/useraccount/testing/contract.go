package useraccounttest

import (
	"context"
	"strings"
	"testing"
	"time"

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

	t.Run("saving devices keeps each device once and touches nothing else", func(t *testing.T) {
		user, err := s.FindByID(ctx, userID, pgtx.Primary)
		require.NoError(t, err)
		isNew, err := user.RecordDevice("10.0.0.1", "cli")
		require.NoError(t, err)
		require.True(t, isNew)
		user.Rename("Unsaved", "Name")

		saved, err := s.SaveDevices(ctx, user)
		require.NoError(t, err)
		require.JSONEq(t, `[{"ip":"10.0.0.1","userAgent":"cli"}]`, string(saved.Record().Devices))
		require.Equal(t, "Ada", *saved.Record().FirstName)

		isNew, err = saved.RecordDevice("10.0.0.1", "cli")
		require.NoError(t, err)
		require.False(t, isNew)
		isNew, err = saved.RecordDevice("10.0.0.2", "cli")
		require.NoError(t, err)
		require.True(t, isNew)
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

	t.Run("lists the users sharing an email exactly", func(t *testing.T) {
		contractUser, _ := ContractUser(userID)
		users, err := s.ListByEmail(ctx, *contractUser.Email, pgtx.Primary)
		require.NoError(t, err)
		require.Len(t, users, 1)
		require.Equal(t, userID, users[0].ID())
		users, err = s.ListByEmail(ctx, strings.ToUpper(*contractUser.Email), pgtx.Primary)
		require.NoError(t, err)
		require.Empty(t, users)
	})

	t.Run("creates the first server admin and finds it by username", func(t *testing.T) {
		lastName := "Admin"
		email := "  First-" + uuid.NewString()[:8] + "@Example.com "
		created, err := s.Create(ctx, models.NewFirstServerAdmin(email, "Ada", &lastName, "hash"))
		require.NoError(t, err)
		require.NotEmpty(t, created.ID())
		rec := created.Record()
		require.Equal(t, models.NormalizeEmail(email), rec.Username)
		require.Equal(t, rec.Username, *rec.Email)
		require.True(t, created.IsServerAdmin())
		require.True(t, *rec.IsAccepted)
		require.True(t, created.IsEmailVerified())
		require.False(t, rec.IsGhost)
		require.Equal(t, []models.AuthMethod{models.AuthMethodEmail}, rec.AuthMethods)
		require.Equal(t, "hash", *rec.HashedPassword)

		found, err := s.FindByUsername(ctx, rec.Username)
		require.NoError(t, err)
		require.Equal(t, created.ID(), found.ID())
		require.NoError(t, s.CreatePasswordKeys(ctx, created))
		profile, err := s.FindProfile(ctx, created.ID())
		require.NoError(t, err)
		require.Nil(t, profile.Keys.PublicKey)
	})

	t.Run("finds a user by exact username and handshake keys by any case", func(t *testing.T) {
		contractUser, _ := ContractUser(userID)
		user, err := s.FindByUsername(ctx, contractUser.Username)
		require.NoError(t, err)
		require.Equal(t, userID, user.ID())
		user, err = s.FindByUsername(ctx, strings.ToUpper(contractUser.Username))
		require.NoError(t, err)
		require.Nil(t, user)

		keys, err := s.ListPasswordHandshakeKeys(ctx, strings.ToUpper(contractUser.Username))
		require.NoError(t, err)
		require.Len(t, keys, 1)
		require.Equal(t, userID, keys[0].UserID)
		require.Equal(t, contractUser.Username, keys[0].Username)
		require.False(t, keys[0].IsAccepted)
		require.Nil(t, keys[0].Verifier)

		keys, err = s.ListPasswordHandshakeKeys(ctx, "nobody@example.com")
		require.NoError(t, err)
		require.Empty(t, keys)
	})

	t.Run("saves the SRP handshake only for a user with key material", func(t *testing.T) {
		_, found, err := s.SaveSrpHandshake(ctx, userID, "client-public", "server-private")
		require.NoError(t, err)
		require.True(t, found)
		_, found, err = s.SaveSrpHandshake(ctx, uuid.NewString(), "client-public", "server-private")
		require.NoError(t, err)
		require.False(t, found)
	})

	t.Run("grants, counts, lists and revokes server admins", func(t *testing.T) {
		user, err := s.FindByID(ctx, userID, pgtx.Primary)
		require.NoError(t, err)
		before, err := s.CountServerAdmins(ctx, pgtx.Primary)
		require.NoError(t, err)

		user.GrantServerAdmin()
		saved, err := s.SaveServerAdmin(ctx, user)
		require.NoError(t, err)
		require.True(t, saved.IsServerAdmin())
		after, err := s.CountServerAdmins(ctx, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, before+1, after)
		adminIDs, err := s.ListServerAdminIDs(ctx, pgtx.Primary)
		require.NoError(t, err)
		require.Contains(t, adminIDs, userID)
		require.Len(t, adminIDs, after)

		term := "contract-" + userID
		users, total, err := s.ListForServerAdmin(ctx, store.ServerAdminUserFilter{Limit: 20, SearchTerm: term, AdminsOnly: true})
		require.NoError(t, err)
		require.Equal(t, 1, total)
		require.Len(t, users, 1)
		require.Equal(t, userID, users[0].ID())
		users, total, err = s.ListForServerAdmin(ctx, store.ServerAdminUserFilter{Limit: 20, Offset: 1, SearchTerm: term})
		require.NoError(t, err)
		require.Equal(t, 1, total)
		require.Empty(t, users)

		saved.RevokeServerAdmin()
		saved, err = s.SaveServerAdmin(ctx, saved)
		require.NoError(t, err)
		require.False(t, saved.IsServerAdmin())
		_, total, err = s.ListForServerAdmin(ctx, store.ServerAdminUserFilter{Limit: 20, SearchTerm: term, AdminsOnly: true})
		require.NoError(t, err)
		require.Zero(t, total)
	})

	t.Run("counts and resets failed password attempts", func(t *testing.T) {
		require.NoError(t, s.IncrementFailedPasswordAttempts(ctx, userID))
		require.NoError(t, s.IncrementFailedPasswordAttempts(ctx, userID))
		user, err := s.FindByID(ctx, userID, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, 2, user.FailedPasswordAttempts())

		require.NoError(t, s.ResetFailedPasswordAttempts(ctx, userID))
		user, err = s.FindByID(ctx, userID, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, 0, user.FailedPasswordAttempts())
	})

	t.Run("counts failed MFA attempts, saves the lock and unlocks", func(t *testing.T) {
		user, err := s.IncrementFailedMfaAttempts(ctx, userID)
		require.NoError(t, err)
		require.Equal(t, 1, *user.Record().ConsecutiveFailedMfaAttempts)
		missing, err := s.IncrementFailedMfaAttempts(ctx, uuid.NewString())
		require.NoError(t, err)
		require.Nil(t, missing)

		for range 4 {
			user, err = s.IncrementFailedMfaAttempts(ctx, userID)
			require.NoError(t, err)
		}
		require.True(t, user.EscalateMfaLock(time.Now()))
		user, err = s.SaveMfaLock(ctx, user)
		require.NoError(t, err)
		require.NotNil(t, user.Record().TemporaryLockDateEnd)
		require.Error(t, user.AssertNotLockedForSignIn(time.Now()))

		require.NoError(t, s.ResetMfaFailures(ctx, userID))
		user, err = s.FindByID(ctx, userID, pgtx.Primary)
		require.NoError(t, err)
		require.Equal(t, 0, *user.Record().ConsecutiveFailedMfaAttempts)
		require.Nil(t, user.Record().TemporaryLockDateEnd)

		locked := true
		rec := user.Record()
		rec.IsLocked = &locked
		_, err = s.SaveMfaLock(ctx, models.Restore(rec))
		require.NoError(t, err)
		require.NoError(t, s.Unlock(ctx, userID))
		user, err = s.FindByID(ctx, userID, pgtx.Primary)
		require.NoError(t, err)
		require.False(t, user.IsPermanentlyLocked())
	})

	t.Run("saves MFA settings and leaves the rest alone", func(t *testing.T) {
		user, err := s.FindByID(ctx, userID, pgtx.Primary)
		require.NoError(t, err)
		require.NoError(t, user.EnableMfa("totp"))
		saved, err := s.SaveMfaSettings(ctx, user)
		require.NoError(t, err)
		require.True(t, saved.IsMfaEnabled())
		require.Equal(t, "totp", saved.SelectedMfaMethod())
		require.Equal(t, user.Record().FirstName, saved.Record().FirstName)

		saved.DisableMfa()
		saved, err = s.SaveMfaSettings(ctx, saved)
		require.NoError(t, err)
		require.False(t, saved.IsMfaEnabled())
		require.Equal(t, "totp", saved.SelectedMfaMethod())
	})
}
