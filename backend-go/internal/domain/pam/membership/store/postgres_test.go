//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/membership/store"
	pammembershiptest "github.com/infisical/api/internal/domain/pam/membership/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixtures struct{ db pg.DB }

func (f fixtures) exec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := f.db.Primary().Exec(t.Context(), sql, args...); err != nil {
		t.Fatalf("%s: %v", sql, err)
	}
}

func (f fixtures) NewOrg(t *testing.T) uuid.UUID { return uuid.MustParse(pgtest.NewOrg(t, f.db)) }

func (f fixtures) NewPamProject(t *testing.T, orgID uuid.UUID) string {
	var id string
	if err := f.db.Primary().QueryRow(t.Context(), `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'pam') RETURNING id`,
		"pam-"+uuid.NewString()[:8], orgID).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func (f fixtures) NewUser(t *testing.T, orgID uuid.UUID, active bool) uuid.UUID {
	id := uuid.New()
	f.exec(t, `INSERT INTO users (id, email, username) VALUES ($1, $2, $2)`, id, id.String()+"@test.local")
	f.exec(t, `INSERT INTO memberships (scope, "scopeOrgId", "actorUserId", "isActive") VALUES ('organization', $1, $2, $3)`, orgID, id, active)
	return id
}

func (f fixtures) NewIdentity(t *testing.T, orgID uuid.UUID, active bool) uuid.UUID {
	id := uuid.New()
	f.exec(t, `INSERT INTO identities (id, name, "orgId") VALUES ($1, $2, $3)`, id, "id-"+id.String()[:8], orgID)
	f.exec(t, `INSERT INTO memberships (scope, "scopeOrgId", "actorIdentityId", "isActive") VALUES ('organization', $1, $2, $3)`, orgID, id, active)
	return id
}

func (f fixtures) NewGroup(t *testing.T, orgID uuid.UUID, active bool, userIDs, identityIDs []uuid.UUID) uuid.UUID {
	id := uuid.New()
	f.exec(t, `INSERT INTO groups (id, "orgId", name, slug) VALUES ($1, $2, $3, $3)`, id, orgID, "g-"+id.String()[:8])
	f.exec(t, `INSERT INTO memberships (scope, "scopeOrgId", "actorGroupId", "isActive") VALUES ('organization', $1, $2, $3)`, orgID, id, active)
	for _, u := range userIDs {
		f.exec(t, `INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2)`, u, id)
	}
	for _, i := range identityIDs {
		f.exec(t, `INSERT INTO identity_group_membership ("identityId", "groupId") VALUES ($1, $2)`, i, id)
	}
	return id
}

func (f fixtures) AddAccessRequest(t *testing.T, projectID string, userID uuid.UUID) {
	f.exec(t, `INSERT INTO project_access_requests ("projectId", "requesterUserId") VALUES ($1, $2)`, projectID, userID)
}

func (f fixtures) AccessRequests(t *testing.T, projectID string) int {
	var n int
	if err := f.db.Primary().QueryRow(t.Context(), `SELECT count(*) FROM project_access_requests WHERE "projectId" = $1`, projectID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func TestPostgresStoreContract(t *testing.T) {
	db := pgtest.New(t)
	pammembershiptest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fixtures{db: db})
}
