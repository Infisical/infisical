package service_test

import (
	"context"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/domain/platform/useraccount/service"
	useraccounttest "github.com/infisical/api/internal/domain/platform/useraccount/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newService(t *testing.T) (*service.Service, *useraccounttest.FakeStore, string) {
	t.Helper()
	fake := useraccounttest.NewFakeStore()
	id := uuid.NewString()
	fake.Seed(useraccounttest.ContractUser(id))
	return service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{Store: fake}), fake, id
}

func requireRefused(t *testing.T, err error, status int, name, message string) {
	t.Helper()
	var apiErr *errutil.Error
	require.ErrorAs(t, err, &apiErr)
	require.Equal(t, status, apiErr.Status)
	require.Equal(t, name, apiErr.Name)
	require.Equal(t, message, apiErr.Message)
}

func TestGetProfile(t *testing.T) {
	ctx := context.Background()
	svc, _, id := newService(t)

	profile, err := svc.GetProfile(ctx, id)
	require.NoError(t, err)
	require.Equal(t, id, profile.User.ID)
	require.Nil(t, profile.User.HashedPassword)
	require.Equal(t, "public-key", *profile.Keys.PublicKey)

	missing := uuid.NewString()
	_, err = svc.GetProfile(ctx, missing)
	requireRefused(t, err, 404, "GetMe", "User with ID '"+missing+"' not found")
}

func TestRename(t *testing.T) {
	ctx := context.Background()
	svc, _, id := newService(t)

	user, err := svc.Rename(ctx, id, "Ada", "Lovelace")
	require.NoError(t, err)
	require.Equal(t, "Ada", *user.Record().FirstName)
	require.Equal(t, "Lovelace", *user.Record().LastName)

	missing := uuid.NewString()
	_, err = svc.Rename(ctx, missing, "Ada", "Lovelace")
	requireRefused(t, err, 404, "UpdateUserName", "User with ID '"+missing+"' not found")
}

func TestChangeAuthMethods(t *testing.T) {
	ctx := context.Background()

	t.Run("dropping email sign-in clears the password", func(t *testing.T) {
		svc, _, id := newService(t)
		user, err := svc.ChangeAuthMethods(ctx, id, []models.AuthMethod{models.AuthMethodEmail, models.AuthMethodGitHub})
		require.NoError(t, err)
		require.NotNil(t, user.Record().HashedPassword)

		user, err = svc.ChangeAuthMethods(ctx, id, []models.AuthMethod{models.AuthMethodGitHub})
		require.NoError(t, err)
		require.Equal(t, []models.AuthMethod{models.AuthMethodGitHub}, user.Record().AuthMethods)
		require.Nil(t, user.Record().HashedPassword)
	})

	t.Run("refuses LDAP and changes nothing", func(t *testing.T) {
		svc, fake, id := newService(t)
		_, err := svc.ChangeAuthMethods(ctx, id, []models.AuthMethod{models.AuthMethodLDAP})
		requireRefused(t, err, 400, "UpdateAuthMethods", "LDAP auth method cannot be updated")

		ldapID := uuid.NewString()
		ldapUser, keys := useraccounttest.ContractUser(ldapID)
		ldapUser.AuthMethods = []models.AuthMethod{models.AuthMethodLDAP}
		fake.Seed(ldapUser, keys)
		_, err = svc.ChangeAuthMethods(ctx, ldapID, []models.AuthMethod{models.AuthMethodEmail})
		requireRefused(t, err, 400, "UpdateAuthMethods", "LDAP auth method cannot be updated")

		for userID, methods := range map[string][]models.AuthMethod{
			id:     {models.AuthMethodEmail, models.AuthMethodGoogle},
			ldapID: {models.AuthMethodLDAP},
		} {
			stored, err := svc.FindUser(ctx, userID, pgtx.Primary)
			require.NoError(t, err)
			require.Equal(t, methods, stored.Record().AuthMethods)
			require.Equal(t, "stored-hash", *stored.Record().HashedPassword)
		}
	})

	t.Run("refuses a user that does not exist", func(t *testing.T) {
		svc, _, _ := newService(t)
		missing := uuid.NewString()
		_, err := svc.ChangeAuthMethods(ctx, missing, []models.AuthMethod{models.AuthMethodEmail})
		requireRefused(t, err, 404, "UpdateAuthMethods", "User with ID '"+missing+"' not found")
	})
}
