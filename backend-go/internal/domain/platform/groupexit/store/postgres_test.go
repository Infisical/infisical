//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/groupexit/store"
	groupexittest "github.com/infisical/api/internal/domain/platform/groupexit/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixtures struct {
	t  *testing.T
	db pg.DB
}

func (f fixtures) exec(sql string, args ...any) {
	f.t.Helper()
	if _, err := f.db.Primary().Exec(context.Background(), sql, args...); err != nil {
		f.t.Fatalf("fixture %q: %v", sql, err)
	}
}

func (f fixtures) count(sql string, args ...any) int {
	f.t.Helper()
	var n int
	if err := f.db.Primary().QueryRow(context.Background(), sql, args...).Scan(&n); err != nil {
		f.t.Fatalf("count %q: %v", sql, err)
	}
	return n
}

func (f fixtures) NewOrg() uuid.UUID { return uuid.MustParse(pgtest.NewOrg(f.t, f.db)) }

func (f fixtures) NewProject(orgID uuid.UUID) string {
	id := uuid.NewString()
	f.exec(`INSERT INTO projects (id, name, slug, "orgId", type) VALUES ($1, $1, $1, $2, 'secret-manager')`, id, orgID)
	return id
}

func (f fixtures) NewUser() uuid.UUID {
	id := uuid.New()
	f.exec(`INSERT INTO users (id, username, email) VALUES ($1, $2, $2)`, id, id.String())
	return id
}

func (f fixtures) AddProjectMember(projectID string, userID uuid.UUID) {
	f.exec(`INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorUserId")
		SELECT 'project', "orgId", id, $2 FROM projects WHERE id = $1`, projectID, userID)
}

func (f fixtures) AddPrivilege(projectID string, userID uuid.UUID, grantID *uuid.UUID) {
	f.exec(`INSERT INTO additional_privileges (name, "projectId", "actorUserId", "grantId") VALUES ($1, $2, $3, $4)`,
		uuid.NewString()[:8], projectID, userID, grantID)
}

func (f fixtures) AddProjectKey(projectID string, receiverID uuid.UUID) {
	f.exec(`INSERT INTO project_keys ("encryptedKey", nonce, "receiverId", "projectId") VALUES ('k', 'n', $1, $2)`, receiverID, projectID)
}

func (f fixtures) CountPrivileges(userID uuid.UUID) int {
	return f.count(`SELECT count(*) FROM additional_privileges WHERE "actorUserId" = $1`, userID)
}

func (f fixtures) CountProjectKeys(userID uuid.UUID) int {
	return f.count(`SELECT count(*) FROM project_keys WHERE "receiverId" = $1`, userID)
}

func TestPostgresStoreContract(t *testing.T) {
	db := pgtest.New(t)
	groupexittest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fixtures{t: t, db: db})
}

func TestPostgresKeepsPrivilegesReachedThroughAGroup(t *testing.T) {
	db := pgtest.New(t)
	f := fixtures{t: t, db: db}
	org := f.NewOrg()
	project := f.NewProject(org)
	user := f.NewUser()
	groupID := uuid.New()
	f.exec(`INSERT INTO groups (id, "orgId", name, slug) VALUES ($1, $2, $3, $3)`, groupID, org, groupID.String())
	f.exec(`INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2)`, user, groupID)
	f.exec(`INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorGroupId") VALUES ('project', $1, $2, $3)`, org, project, groupID)
	f.AddPrivilege(project, user, nil)

	if _, err := store.NewPostgres(pgtx.PoolConn(db)).DeleteUnreachablePrivileges(context.Background(), org, []uuid.UUID{user}, nil); err != nil {
		t.Fatal(err)
	}
	if f.CountPrivileges(user) != 1 {
		t.Fatal("a privilege the user still reaches through a group was deleted")
	}
}
