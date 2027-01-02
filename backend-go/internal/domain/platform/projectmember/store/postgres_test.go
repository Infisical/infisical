//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectmember/store"
	projectmembertest "github.com/infisical/api/internal/domain/platform/projectmember/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixtures struct {
	t  *testing.T
	db pg.DB
}

func (f fixtures) insert(sql string, args ...any) string {
	f.t.Helper()
	var id string
	if err := f.db.Primary().QueryRow(f.t.Context(), sql, args...).Scan(&id); err != nil {
		f.t.Fatalf("fixture %q: %v", sql, err)
	}
	return id
}

func (f fixtures) NewOrg() uuid.UUID { return uuid.MustParse(pgtest.NewOrg(f.t, f.db)) }

func (f fixtures) NewIdentity(orgID uuid.UUID, name string) uuid.UUID {
	return uuid.MustParse(f.insert(`INSERT INTO identities ("orgId", name) VALUES ($1, $2) RETURNING id::text`, orgID, name))
}

func (f fixtures) NewProject(orgID uuid.UUID) string {
	name := "project-" + uuid.NewString()[:8]
	return f.insert(`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'secret-manager') RETURNING id`, name, orgID)
}

func (f fixtures) NewUser(username string) uuid.UUID {
	return uuid.MustParse(f.insert(`INSERT INTO users (username, email) VALUES ($1, $1) RETURNING id::text`, username))
}

func (f fixtures) NewGhostUser() uuid.UUID {
	return uuid.MustParse(f.insert(`INSERT INTO users (username, "isGhost") VALUES ($1, true) RETURNING id::text`, "ghost-"+uuid.NewString()))
}

func (f fixtures) AddAlias(org, user uuid.UUID, kind, identifier string) {
	f.insert(`INSERT INTO user_aliases ("orgId", "userId", "aliasType", "externalId") VALUES ($1, $2, $3, $4) RETURNING id::text`, org, user, kind, identifier)
}

func (f fixtures) AddMember(projectID string, userID uuid.UUID, roles ...string) uuid.UUID {
	id := f.insert(`INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorUserId")
		SELECT 'project', "orgId", id, $2 FROM projects WHERE id = $1 RETURNING id::text`, projectID, userID)
	for _, role := range roles {
		f.insert(`INSERT INTO membership_roles (role, "membershipId") VALUES ($1, $2) RETURNING id::text`, role, id)
	}
	return uuid.MustParse(id)
}

func (f fixtures) GrantCustomRole(membershipID uuid.UUID, slug string) {
	roleID := f.insert(`INSERT INTO roles (name, slug, permissions, "projectId")
		SELECT $1, $1, '[]', "scopeProjectId" FROM memberships WHERE id = $2 RETURNING id::text`, slug, membershipID)
	f.insert(`INSERT INTO membership_roles (role, "customRoleId", "membershipId") VALUES ('custom', $1, $2) RETURNING id::text`, roleID, membershipID)
}

func (f fixtures) AddOrgMember(orgID, userID uuid.UUID, active bool) {
	f.insert(`INSERT INTO memberships (scope, "scopeOrgId", "actorUserId", "isActive") VALUES ('organization', $1, $2, $3) RETURNING id::text`,
		orgID, userID, active)
}

func (f fixtures) OrgMemberID(orgID, userID uuid.UUID) uuid.UUID {
	return uuid.MustParse(f.insert(`SELECT id::text FROM memberships WHERE scope = 'organization' AND "scopeOrgId" = $1 AND "actorUserId" = $2`, orgID, userID))
}

func (f fixtures) AddOrgMemberViaGroup(orgID, userID uuid.UUID) {
	name := "group-" + uuid.NewString()[:8]
	groupID := f.insert(`INSERT INTO groups (name, slug, "orgId") VALUES ($1, $1, $2) RETURNING id::text`, name, orgID)
	f.insert(`INSERT INTO memberships (scope, "scopeOrgId", "actorGroupId", "isActive") VALUES ('organization', $1, $2, true) RETURNING id::text`,
		orgID, groupID)
	f.insert(`INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2) RETURNING id::text`, userID, groupID)
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	projectmembertest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fixtures{t: t, db: db})
}
