//go:build integration

package store_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/pam/permission/models"
	"github.com/infisical/api/internal/domain/pam/permission/store"
	pampermissiontest "github.com/infisical/api/internal/domain/pam/permission/testing"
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
	if _, err := f.db.Primary().Exec(f.t.Context(), sql, args...); err != nil {
		f.t.Fatalf("%s: %v", sql, err)
	}
}

func (f fixtures) NewProject() (uuid.UUID, string) {
	projectID := pgtest.NewProject(f.t, f.db)
	var orgID uuid.UUID
	if err := f.db.Primary().QueryRow(f.t.Context(), `SELECT "orgId" FROM projects WHERE id = $1`, projectID).Scan(&orgID); err != nil {
		f.t.Fatal(err)
	}
	return orgID, projectID
}

func (f fixtures) NewActor(orgID uuid.UUID, kind models.ActorKind) models.Actor {
	actor := models.Actor{Kind: kind, ID: uuid.New()}
	switch kind {
	case models.ActorUser:
		f.exec(`INSERT INTO users (id, email, username) VALUES ($1, $2, $2)`, actor.ID, actor.ID.String()+"@test.local")
		f.exec(`INSERT INTO memberships (scope, "scopeOrgId", "actorUserId", "isActive") VALUES ('organization', $1, $2, true)`, orgID, actor.ID)
	case models.ActorIdentity:
		f.exec(`INSERT INTO identities (id, name, "orgId") VALUES ($1, $2, $3)`, actor.ID, actor.ID.String(), orgID)
		f.exec(`INSERT INTO memberships (scope, "scopeOrgId", "actorIdentityId", "isActive") VALUES ('organization', $1, $2, true)`, orgID, actor.ID)
	case models.ActorGroup:
		f.t.Fatalf("NewActor: groups are created with NewGroup")
	}
	return actor
}

func (f fixtures) NewGroup(orgID uuid.UUID, members ...models.Actor) models.Actor {
	group := models.Actor{Kind: models.ActorGroup, ID: uuid.New()}
	f.exec(`INSERT INTO groups (id, "orgId", name, slug) VALUES ($1, $2, $3, $3)`, group.ID, orgID, group.ID.String())
	for _, m := range members {
		if m.Kind == models.ActorUser {
			f.exec(`INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2)`, m.ID, group.ID)
		} else {
			f.exec(`INSERT INTO identity_group_membership ("identityId", "groupId") VALUES ($1, $2)`, m.ID, group.ID)
		}
	}
	return group
}

func actorColumn(kind models.ActorKind) string {
	return map[models.ActorKind]string{models.ActorUser: `"actorUserId"`, models.ActorIdentity: `"actorIdentityId"`, models.ActorGroup: `"actorGroupId"`}[kind]
}

func (f fixtures) insertRoles(membershipID uuid.UUID, roles []models.RoleGrant) {
	for _, r := range roles {
		f.exec(`INSERT INTO membership_roles ("membershipId", role, "isTemporary", "temporaryAccessEndTime") VALUES ($1, $2, $3, $4)`,
			membershipID, r.Slug, r.IsTemporary, r.EndsAt)
		time.Sleep(time.Millisecond)
	}
}

func (f fixtures) GrantProject(orgID uuid.UUID, projectID string, holder models.Actor, roles ...models.RoleGrant) {
	id := uuid.New()
	f.exec(fmt.Sprintf(`INSERT INTO memberships (id, scope, "scopeOrgId", "scopeProjectId", %s, "isActive") VALUES ($1, 'project', $2, $3, $4, true)`,
		actorColumn(holder.Kind)), id, orgID, projectID, holder.ID)
	f.insertRoles(id, roles)
}

func (f fixtures) GrantResource(orgID uuid.UUID, projectID string, holder models.Actor, resource models.Resource, isActive bool, roles ...models.RoleGrant) models.Membership {
	id := uuid.New()
	f.exec(fmt.Sprintf(`INSERT INTO memberships (id, scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", %s, "isActive")
		VALUES ($1, 'resource', $2, $3, $4, $5, $6, $7)`, actorColumn(holder.Kind)),
		id, orgID, projectID, string(resource.Type), resource.ID, holder.ID, isActive)
	f.insertRoles(id, roles)
	return models.Membership{ID: id}
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	pampermissiontest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fixtures{t: t, db: db})
}
