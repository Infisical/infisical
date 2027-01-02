//go:build integration

package store_test

import (
	"fmt"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/group/store"
	grouptest "github.com/infisical/api/internal/domain/platform/group/testing"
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

func (f fixtures) orgMembership(column string, actorID, orgID uuid.UUID) {
	membershipID := f.insert(fmt.Sprintf(
		`INSERT INTO memberships (scope, "scopeOrgId", %q) VALUES ('organization', $1, $2) RETURNING id::text`, column), orgID, actorID)
	f.insert(`INSERT INTO membership_roles (role, "membershipId") VALUES ('member', $1) RETURNING id::text`, membershipID)
}

func (f fixtures) NewGroup(orgID uuid.UUID, name string) uuid.UUID {
	id := uuid.MustParse(f.insert(`INSERT INTO groups ("orgId", name, slug) VALUES ($1, $2, $2) RETURNING id::text`, orgID, name))
	f.orgMembership("actorGroupId", id, orgID)
	return id
}

func (f fixtures) LinkGroupToOrg(groupID, orgID uuid.UUID) {
	f.orgMembership("actorGroupId", groupID, orgID)
}

func (f fixtures) NewUser(orgID uuid.UUID, firstName string) uuid.UUID {
	id := uuid.MustParse(f.insert(
		`INSERT INTO users (username, "firstName") VALUES ($1, $2) RETURNING id::text`, firstName+"@"+uuid.NewString()+".example.com", firstName))
	f.orgMembership("actorUserId", id, orgID)
	return id
}

func (f fixtures) NewIdentity(orgID uuid.UUID, name string) uuid.UUID {
	id := uuid.MustParse(f.insert(`INSERT INTO identities (name, "orgId") VALUES ($1, $2) RETURNING id::text`, name, orgID))
	f.orgMembership("actorIdentityId", id, orgID)
	return id
}

func (f fixtures) NewProject(orgID uuid.UUID, name string) string {
	return f.insert(`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $2, $3, 'secret-manager') RETURNING id`,
		name, name+"-"+uuid.NewString()[:8], orgID)
}

func (f fixtures) AddUserToGroup(groupID, userID uuid.UUID) {
	f.insert(`INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2) RETURNING id::text`, userID, groupID)
}

func (f fixtures) AddIdentityToGroup(groupID, identityID uuid.UUID) {
	f.insert(`INSERT INTO identity_group_membership ("identityId", "groupId") VALUES ($1, $2) RETURNING id::text`, identityID, groupID)
}

func (f fixtures) AddGroupToProject(groupID uuid.UUID, projectID string) {
	f.insert(`INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorGroupId")
		SELECT 'project', "orgId", id, $2 FROM projects WHERE id = $1 RETURNING id::text`, projectID, groupID)
}

func (f fixtures) grantRole(groupID uuid.UUID, projectID, role string, customRoleID *string) {
	f.insert(`INSERT INTO membership_roles (role, "customRoleId", "membershipId")
		SELECT $3, $4::uuid, id FROM memberships WHERE scope = 'project' AND "scopeProjectId" = $1 AND "actorGroupId" = $2
		RETURNING id::text`, projectID, groupID, role, customRoleID)
}

func (f fixtures) GrantProjectRole(groupID uuid.UUID, projectID, role string) {
	f.grantRole(groupID, projectID, role, nil)
}

func (f fixtures) GrantCustomProjectRole(groupID uuid.UUID, projectID, slug string) {
	roleID := f.insert(`INSERT INTO roles (name, slug, permissions, "projectId") VALUES ($1, $1, '[]', $2) RETURNING id::text`, slug, projectID)
	f.grantRole(groupID, projectID, "custom", &roleID)
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	grouptest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fixtures{t: t, db: db})
}
