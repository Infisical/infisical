package service_test

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/platform/useraccount/models"
	"github.com/infisical/api/internal/domain/platform/useraccount/service"
	"github.com/infisical/api/internal/domain/platform/useraccount/store"
	useraccounttest "github.com/infisical/api/internal/domain/platform/useraccount/testing"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeLicense struct{ userManagement bool }

func (f fakeLicense) InstanceEntitlements() *licensemodels.InstanceEntitlements {
	e, _ := licensemodels.RestoreInstanceEntitlements(licensemodels.InstanceTypeEnterpriseOnPrem,
		map[string]any{"instanceUserManagement": f.userManagement}, "")
	return e
}

func serverAdmins(t *testing.T, licensed bool, users ...models.Record) (*service.ServerAdmins, *useraccounttest.FakeStore) {
	t.Helper()
	fake := useraccounttest.NewFakeStore()
	for _, rec := range users {
		fake.Seed(rec, models.KeyMaterial{})
	}
	return service.NewServerAdmins(&service.ServerAdminDeps{Store: fake, License: fakeLicense{userManagement: licensed}}), fake
}

func account(id, username string, admin bool) models.Record {
	email := username + "@example.com"
	return models.Record{ID: id, Username: username, Email: &email, SuperAdmin: &admin}
}

func isAdmin(t *testing.T, fake *useraccounttest.FakeStore, id string) bool {
	t.Helper()
	user, err := fake.FindByID(context.Background(), id, pgtx.Primary)
	require.NoError(t, err)
	return user.IsServerAdmin()
}

func TestServerAdminsListPagesTheMatchingUsersWithTheTotal(t *testing.T) {
	svc, _ := serverAdmins(t, true, account("1", "alice", false), account("2", "alex", true), account("3", "bob", false))
	users, total, err := svc.ListUsers(context.Background(), store.ServerAdminUserFilter{Limit: 1, Offset: 1, SearchTerm: "al"})
	require.NoError(t, err)
	require.Equal(t, 2, total)
	require.Len(t, users, 1)
	require.Equal(t, "alice", users[0].Record().Username)

	users, total, err = svc.ListUsers(context.Background(), store.ServerAdminUserFilter{Limit: 20, AdminsOnly: true})
	require.NoError(t, err)
	require.Equal(t, 1, total)
	require.Equal(t, "2", users[0].ID())
}

func TestServerAdminsGrant(t *testing.T) {
	svc, fake := serverAdmins(t, true, account("1", "alice", false))
	require.NoError(t, svc.Grant(context.Background(), "1"))
	require.True(t, isAdmin(t, fake, "1"))
	require.NoError(t, svc.Grant(context.Background(), "missing"))
}

func TestServerAdminsGrantNeedsTheEntitlement(t *testing.T) {
	svc, fake := serverAdmins(t, false, account("1", "alice", false))
	err := svc.Grant(context.Background(), "1")
	require.ErrorContains(t, err, "due to plan restriction")
	require.False(t, isAdmin(t, fake, "1"))
}

func TestServerAdminsRevoke(t *testing.T) {
	svc, fake := serverAdmins(t, true, account("1", "alice", true), account("2", "bob", true), account("3", "carol", false))
	user, err := svc.Revoke(context.Background(), "1")
	require.NoError(t, err)
	require.False(t, user.IsServerAdmin())

	_, err = svc.Revoke(context.Background(), "2")
	require.ErrorContains(t, err, "Cannot remove the only server admin on this instance.")
	require.True(t, isAdmin(t, fake, "2"))

	_, err = svc.Revoke(context.Background(), "3")
	require.NoError(t, err)

	_, err = svc.Revoke(context.Background(), "missing")
	var appErr *errutil.Error
	require.ErrorAs(t, err, &appErr)
	require.Equal(t, 404, appErr.Status)
}
