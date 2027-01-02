//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/project/models"
	"github.com/infisical/api/internal/domain/pam/project/store"
	pamprojecttest "github.com/infisical/api/internal/domain/pam/project/testing"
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

func (f fixtures) admin(t *testing.T, orgID uuid.UUID, column string, id uuid.UUID, role string, temporary bool) {
	membershipID := uuid.New()
	f.exec(t, `INSERT INTO memberships (id, scope, "scopeOrgId", `+column+`, "isActive") VALUES ($1, 'organization', $2, $3, true)`, membershipID, orgID, id)
	f.exec(t, `INSERT INTO membership_roles ("membershipId", role, "isTemporary") VALUES ($1, $2, $3)`, membershipID, role, temporary)
}

func (f fixtures) NewOrgWithAdmins(t *testing.T) (uuid.UUID, models.OrgAdmins) {
	orgID := uuid.MustParse(pgtest.NewOrg(t, f.db))
	admins := models.OrgAdmins{UserIDs: []uuid.UUID{uuid.New()}, IdentityIDs: []uuid.UUID{uuid.New()}, GroupIDs: []uuid.UUID{uuid.New()}}
	member, temporaryAdmin := uuid.New(), uuid.New()
	for _, u := range []uuid.UUID{admins.UserIDs[0], member, temporaryAdmin} {
		f.exec(t, `INSERT INTO users (id, email, username) VALUES ($1, $2, $2)`, u, u.String()+"@test.local")
	}
	f.exec(t, `INSERT INTO identities (id, name, "orgId") VALUES ($1, $2, $3)`, admins.IdentityIDs[0], admins.IdentityIDs[0].String(), orgID)
	f.exec(t, `INSERT INTO groups (id, "orgId", name, slug) VALUES ($1, $2, $3, $3)`, admins.GroupIDs[0], orgID, admins.GroupIDs[0].String())
	f.admin(t, orgID, `"actorUserId"`, admins.UserIDs[0], "admin", false)
	f.admin(t, orgID, `"actorIdentityId"`, admins.IdentityIDs[0], "admin", false)
	f.admin(t, orgID, `"actorGroupId"`, admins.GroupIDs[0], "admin", false)
	f.admin(t, orgID, `"actorUserId"`, member, "member", false)
	f.admin(t, orgID, `"actorUserId"`, temporaryAdmin, "admin", true)
	return orgID, admins
}

func (f fixtures) NewPamProject(t *testing.T, orgID uuid.UUID) string {
	var id string
	if err := f.db.Primary().QueryRow(t.Context(), `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'pam') RETURNING id`,
		"pam-"+uuid.NewString()[:8], orgID).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func (f fixtures) count(t *testing.T, sql, projectID string) int {
	var n int
	if err := f.db.Primary().QueryRow(t.Context(), sql, projectID).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func (f fixtures) SeededAdminCount(t *testing.T, projectID string) int {
	return f.count(t, `SELECT count(*) FROM memberships m JOIN membership_roles mr ON mr."membershipId" = m.id
		WHERE m.scope = 'project' AND m."scopeProjectId" = $1 AND mr.role = 'admin'`, projectID)
}

func (f fixtures) TemplateCount(t *testing.T, projectID string) int {
	return f.count(t, `SELECT count(*) FROM pam_account_templates WHERE "projectId" = $1
		AND (policies IS NULL OR policies->'output-masking'->'presets'->>0 = 'account-credentials')
		AND (settings->>'recordingEnabled')::boolean`, projectID)
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	pamprojecttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fixtures{db: db})
}
