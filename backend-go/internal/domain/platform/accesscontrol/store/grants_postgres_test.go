//go:build integration

package store_test

import (
	"fmt"
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/accesscontrol/store"
	accesscontroltest "github.com/infisical/api/internal/domain/platform/accesscontrol/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// grantRows inserts the rows a Grants store reads.
type grantRows struct {
	t  *testing.T
	db pg.DB
}

func (g grantRows) insert(sql string, args ...any) uuid.UUID {
	g.t.Helper()
	var id uuid.UUID
	if err := g.db.Primary().QueryRow(g.t.Context(), sql+" RETURNING id", args...).Scan(&id); err != nil {
		g.t.Fatalf("insert fixture: %v\n%s", err, sql)
	}
	return id
}

func (g grantRows) NewOrg() uuid.UUID { return uuid.MustParse(pgtest.NewOrg(g.t, g.db)) }

func (g grantRows) NewProject(orgID uuid.UUID) string {
	g.t.Helper()
	var id string
	slug := "p-" + uuid.NewString()[:18]
	err := g.db.Primary().QueryRow(g.t.Context(),
		`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'secret-manager') RETURNING id`, slug, orgID).Scan(&id)
	if err != nil {
		g.t.Fatalf("insert project: %v", err)
	}
	return id
}

func (g grantRows) NewUser() uuid.UUID {
	return g.insert(`INSERT INTO users (username) VALUES ($1)`, "user-"+uuid.NewString())
}

func (g grantRows) NewIdentity(orgID uuid.UUID, name string) uuid.UUID {
	return g.insert(`INSERT INTO identities (name, "orgId") VALUES ($1, $2)`, name, orgID)
}

func (g grantRows) NewGroup(orgID uuid.UUID) uuid.UUID {
	return g.insert(`INSERT INTO groups (name, slug, "orgId") VALUES ($1, $1, $2)`, "group-"+uuid.NewString(), orgID)
}

func (g grantRows) AddToGroup(groupID uuid.UUID, member models.Actor) {
	if member.Kind == models.ActorUser {
		g.insert(`INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2)`, member.ID, groupID)
		return
	}
	g.insert(`INSERT INTO identity_group_membership ("identityId", "groupId") VALUES ($1, $2)`, member.ID, groupID)
}

func (g grantRows) NewCustomRole(orgID uuid.UUID, projectID, slug string, permissions []byte) uuid.UUID {
	return g.insert(`INSERT INTO roles (name, slug, permissions, "projectId") VALUES ($1, $1, $2::jsonb, $3)`, slug, string(permissions), projectID)
}

func actorColumn(actor models.Actor) string {
	return map[models.ActorKind]string{
		models.ActorUser: `"actorUserId"`, models.ActorIdentity: `"actorIdentityId"`, models.ActorGroup: `"actorGroupId"`,
	}[actor.Kind]
}

func nullable(s string) *string {
	if s == "" {
		return nil
	}
	return &s
}

func (g grantRows) AddMembership(scope models.Scope, actor models.Actor, isActive bool, roles ...accesscontroltest.RoleSeed) uuid.UUID {
	id := g.insert(fmt.Sprintf(`INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", "isActive", %s)
		VALUES ($1, $2, $3, $4, $5, $6, $7)`, actorColumn(actor)),
		string(scope.Kind), scope.OrgID, nullable(scope.ProjectID), nullable(scope.ResourceType), nullable(scope.ResourceID), isActive, actor.ID)
	for _, role := range roles {
		g.insert(`INSERT INTO membership_roles ("membershipId", role, "customRoleId", "isTemporary", "temporaryAccessEndTime") VALUES ($1, $2, $3, $4, $5)`,
			id, role.Role, role.CustomRoleID, role.IsTemporary, role.EndsAt)
	}
	return id
}

func (g grantRows) AddPrivilege(seed accesscontroltest.PrivilegeSeed) uuid.UUID {
	return g.insert(fmt.Sprintf(`INSERT INTO additional_privileges (name, permissions, "orgId", "projectId", "isTemporary", "temporaryAccessEndTime", %s)
		VALUES ($1, $2::jsonb, $3, $4, $5, $6, $7)`, actorColumn(seed.Actor)),
		"p-"+uuid.NewString()[:8], string(seed.Permissions), seed.OrgID, nullable(seed.ProjectID), seed.IsTemporary, seed.EndsAt, seed.Actor.ID)
}

func (g grantRows) AddAttribute(orgID uuid.UUID, actor models.Actor, key, value string) uuid.UUID {
	column := `"userId"`
	if actor.Kind == models.ActorIdentity {
		column = `"identityId"`
	}
	return g.insert(fmt.Sprintf(`INSERT INTO identity_metadata (key, value, "orgId", %s) VALUES ($1, $2, $3, $4)`, column), key, value, orgID, actor.ID)
}

func TestGrantsPostgres_Contract(t *testing.T) {
	db := pgtest.New(t)
	accesscontroltest.RunGrantsContract(t, store.NewGrantsPostgres(pgtx.PoolConn(db)), grantRows{t: t, db: db})
}

func (g grantRows) NewSubOrg(rootOrgID uuid.UUID) uuid.UUID {
	return g.insert(`INSERT INTO organizations (name, slug, "rootOrgId", "parentOrgId") VALUES ($1, $1, $2, $2)`, "org-"+uuid.NewString(), rootOrgID)
}

func (g grantRows) AssignRole(roleID, orgID uuid.UUID) {
	g.AddMembership(models.OrgScope(orgID), models.Actor{Kind: models.ActorUser, ID: g.NewUser()}, true,
		accesscontroltest.RoleSeed{Role: models.CustomSlug, CustomRoleID: &roleID})
}

func TestRolesPostgres_Contract(t *testing.T) {
	db := pgtest.New(t)
	accesscontroltest.RunRolesContract(t, store.NewRolesPostgres(pgtx.PoolConn(db)), grantRows{t: t, db: db})
}

func TestPrivilegesPostgres_Contract(t *testing.T) {
	db := pgtest.New(t)
	accesscontroltest.RunPrivilegesContract(t, store.NewPrivilegesPostgres(pgtx.PoolConn(db)), grantRows{t: t, db: db})
}

func TestGroupsPostgres_Contract(t *testing.T) {
	db := pgtest.New(t)
	accesscontroltest.RunGroupsContract(t, store.NewGroupsPostgres(pgtx.PoolConn(db)), grantRows{t: t, db: db})
}

func (g grantRows) LinkGroupToOrg(groupID, orgID uuid.UUID) {
	g.AddMembership(models.OrgScope(orgID), models.Actor{Kind: models.ActorGroup, ID: groupID}, true)
}

func TestGroupMembersPostgres_Contract(t *testing.T) {
	db := pgtest.New(t)
	accesscontroltest.RunGroupMembersContract(t, store.NewGroupMembersPostgres(pgtx.PoolConn(db)), grantRows{t: t, db: db})
}

func TestIdentityAttributesPostgres_Contract(t *testing.T) {
	db := pgtest.New(t)
	accesscontroltest.RunIdentityAttributesContract(t, store.NewIdentityAttributesPostgres(pgtx.PoolConn(db)), grantRows{t: t, db: db})
}

func TestMembershipsPostgres_Contract(t *testing.T) {
	db := pgtest.New(t)
	accesscontroltest.RunMembershipsContract(t, store.NewMembershipsPostgres(pgtx.PoolConn(db)), grantRows{t: t, db: db})
}
