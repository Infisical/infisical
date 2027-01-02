//go:build integration

package store_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/identitylisting/store"
	identitylistingtest "github.com/infisical/api/internal/domain/platform/identitylisting/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type pgSeeder struct{ db pg.DB }

func (s pgSeeder) NewOrg(t *testing.T) uuid.UUID { return uuid.MustParse(pgtest.NewOrg(t, s.db)) }

func (s pgSeeder) NewProject(t *testing.T, orgID uuid.UUID) string {
	t.Helper()
	var id string
	require.NoError(t, s.db.Primary().QueryRow(t.Context(), `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'secret-manager') RETURNING id`,
		fmt.Sprintf("p-%d", time.Now().UnixNano()), orgID).Scan(&id))
	return id
}

func (s pgSeeder) NewIdentity(t *testing.T, orgID uuid.UUID) uuid.UUID {
	t.Helper()
	var id uuid.UUID
	require.NoError(t, s.db.Primary().QueryRow(t.Context(), `INSERT INTO identities (name, "orgId") VALUES ($1, $2) RETURNING id`,
		fmt.Sprintf("i-%d", time.Now().UnixNano()), orgID).Scan(&id))
	return id
}

func (s pgSeeder) AddMembership(t *testing.T, m identitylistingtest.Membership) uuid.UUID {
	t.Helper()
	scope := "organization"
	if m.ProjectID != nil {
		scope = "project"
	}
	var id uuid.UUID
	require.NoError(t, s.db.Primary().QueryRow(t.Context(), `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorIdentityId", "lastLoginTime", "lastLoginAuthMethod")
		VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, scope, m.OrgID, m.ProjectID, m.IdentityID, m.LastLoginTime, m.LastLoginAuthMethod).Scan(&id))
	for i, role := range m.Roles {
		_, err := s.db.Primary().Exec(t.Context(), `INSERT INTO membership_roles ("membershipId", role, "createdAt") VALUES ($1, $2, $3)`,
			id, role, time.Now().Add(time.Duration(i)*time.Second))
		require.NoError(t, err)
	}
	return id
}

func TestPostgresStoreContract(t *testing.T) {
	db := pgtest.New(t)
	identitylistingtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), pgSeeder{db: db})
}
