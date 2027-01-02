//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/organizations/models"
	"github.com/infisical/api/internal/domain/platform/organizations/store"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_ListForInstanceAdmin(t *testing.T) {
	ctx := context.Background()
	db := pgtest.New(t)
	exec := func(query string, args ...any) uuid.UUID {
		t.Helper()
		var id uuid.UUID
		require.NoError(t, db.Primary().QueryRow(ctx, query, args...).Scan(&id))
		return id
	}
	org := func(name string, root *uuid.UUID) uuid.UUID {
		return exec(`INSERT INTO organizations (name, slug, "rootOrgId", "parentOrgId") VALUES ($1, $1, $2, $2) RETURNING id`, name, root)
	}
	user := func(name string, ghost bool) uuid.UUID {
		return exec(`INSERT INTO users (email, username, "isGhost") VALUES ($1, $2, $3) RETURNING id`, name+"@example.com", name, ghost)
	}
	member := func(orgID, userID uuid.UUID, role string) uuid.UUID {
		id := exec(`INSERT INTO memberships (scope, "scopeOrgId", "actorUserId", status) VALUES ('organization', $1, $2, 'accepted') RETURNING id`, orgID, userID)
		exec(`INSERT INTO membership_roles ("membershipId", role) VALUES ($1, $2) RETURNING id`, id, role)
		return id
	}

	marker := uuid.NewString()[:8]
	acme := org(marker+"-acme", nil)
	alice := user(marker+"alice", false)
	membershipID := member(acme, alice, "admin")
	member(acme, user(marker+"ghost", true), "admin")
	exec(`INSERT INTO projects (name, slug, "orgId", type) VALUES ('p1', $1, $2, 'secret-manager') RETURNING id`, marker+"-p1", acme)

	ghostOnly := org(marker+"-ghostly", nil)
	member(ghostOnly, user(marker+"ghost2", true), "admin")
	sub := org(marker+"-acme-sub", &acme)
	member(sub, alice, "admin")
	org(marker+"-empty", nil)
	org(marker+"-zeta", nil)
	member(org(marker+"-zz", nil), alice, "member")

	st := store.NewPostgres(pgtx.PoolConn(db))
	page, err := st.ListForInstanceAdmin(ctx, models.InstanceAdminOrganizationsQuery{Search: marker, Limit: 20})
	require.NoError(t, err)
	require.Equal(t, 2, page.Total)
	require.Len(t, page.Organizations, 2)
	got := page.Organizations[0]
	require.Equal(t, acme, got.View.ID)
	require.Len(t, got.Members, 1)
	require.Equal(t, alice, got.Members[0].UserID)
	require.Equal(t, membershipID, got.Members[0].MembershipID)
	require.Equal(t, "admin", got.Members[0].Role)
	require.Len(t, got.Projects, 1)
	require.Equal(t, "p1", got.Projects[0].Name)

	page, err = st.ListForInstanceAdmin(ctx, models.InstanceAdminOrganizationsQuery{Search: marker + "%", Limit: 20})
	require.NoError(t, err)
	require.Zero(t, page.Total)
	require.Empty(t, page.Organizations)
}
