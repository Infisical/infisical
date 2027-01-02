package service_test

import (
	"context"
	"io"
	"log/slog"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/service"
	"github.com/infisical/api/internal/domain/platform/organizations/store"
	organizationstest "github.com/infisical/api/internal/domain/platform/organizations/testing"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeAdminAccess struct {
	members map[[2]uuid.UUID]bool
	grants  int
}

func (f *fakeAdminAccess) HasOrgMembership(_ context.Context, orgID, userID uuid.UUID) (bool, error) {
	return f.members[[2]uuid.UUID{orgID, userID}], nil
}

func (f *fakeAdminAccess) GrantOrgAdmin(_ context.Context, orgID, userID uuid.UUID) (*models.Membership, error) {
	f.members[[2]uuid.UUID{orgID, userID}] = true
	f.grants++
	return &models.Membership{ID: uuid.New(), Role: "admin", Status: "accepted", IsActive: true}, nil
}

func newInstanceAdminService(st *organizationstest.FakeStore, access *fakeAdminAccess) *service.Service {
	runner := pgtx.NewInMemoryRunner[store.Store](st, func() func() { return func() {} })
	return service.New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)),
		&service.Deps{Store: st, Tx: runner, AdminAccess: access})
}

func TestJoinAsInstanceAdmin(t *testing.T) {
	ctx := context.Background()
	st := organizationstest.NewFakeStore()
	orgID := st.Add(organizationstest.Seed{Name: "acme"})
	access := &fakeAdminAccess{members: map[[2]uuid.UUID]bool{}}
	svc := newInstanceAdminService(st, access)
	admin := uuid.New()

	_, err := svc.JoinAsInstanceAdmin(ctx, uuid.New(), admin)
	require.ErrorContains(t, err, "Could not organization with ID")
	require.Zero(t, access.grants)

	m, err := svc.JoinAsInstanceAdmin(ctx, orgID, admin)
	require.NoError(t, err)
	require.Equal(t, "admin", m.Role)
	require.Equal(t, "accepted", m.Status)

	_, err = svc.JoinAsInstanceAdmin(ctx, orgID, admin)
	require.ErrorContains(t, err, "You are already a part of the organization with ID "+orgID.String())
	require.Equal(t, 1, access.grants)
}

func TestDeleteOrganizationAsInstanceAdmin_Missing(t *testing.T) {
	svc := newInstanceAdminService(organizationstest.NewFakeStore(), &fakeAdminAccess{})
	id := uuid.New()
	_, err := svc.DeleteOrganizationAsInstanceAdmin(context.Background(), id)
	require.ErrorContains(t, err, "Organization with ID '"+id.String()+"' not found")
}

func TestListForInstanceAdmin(t *testing.T) {
	st := organizationstest.NewFakeStore()
	withMember := st.Add(organizationstest.Seed{Name: "beta"})
	st.Add(organizationstest.Seed{Name: "alpha-empty"})
	sub := st.Add(organizationstest.Seed{Name: "beta-sub", RootOrgID: withMember})
	st.SeedInstanceAdminMember(withMember, models.InstanceAdminOrgMember{UserID: uuid.New(), Username: "a", Role: "admin"})
	st.SeedInstanceAdminMember(sub, models.InstanceAdminOrgMember{UserID: uuid.New(), Username: "b", Role: "admin"})

	page, err := newInstanceAdminService(st, nil).ListForInstanceAdmin(context.Background(),
		models.InstanceAdminOrganizationsQuery{Search: "BET", Limit: 20})
	require.NoError(t, err)
	require.Equal(t, 1, page.Total)
	require.Len(t, page.Organizations, 1)
	require.Equal(t, withMember, page.Organizations[0].View.ID)
	require.Len(t, page.Organizations[0].Members, 1)
}
