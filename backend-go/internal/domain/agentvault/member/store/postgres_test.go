//go:build integration

package store_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/domain/agentvault/member/store"
	membertest "github.com/infisical/api/internal/domain/agentvault/member/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct {
	t  *testing.T
	db pg.DB
}

func (s seeder) scan(t membertest.TB, query string, args ...any) string {
	t.Helper()
	var id string
	if err := s.db.Primary().QueryRow(context.Background(), query, args...).Scan(&id); err != nil {
		t.Fatalf("seed: %v", err)
	}
	return id
}

func unique() string { return fmt.Sprintf("%d", time.Now().UnixNano()) }

func (s seeder) Scope(t membertest.TB) (string, string) {
	org := pgtest.NewOrg(s.t, s.db)
	slug := "av-" + unique()
	project := s.scan(t, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'agent-vault') RETURNING id`, slug, org)
	return org, project
}

func (s seeder) OrgActor(t membertest.TB, orgID string, kind models.Type, name string) string {
	var id string
	switch kind {
	case models.TypeUser:
		id = s.scan(t, `INSERT INTO users (email, username) VALUES ($1, $1) RETURNING id::text`, name)
		s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "actorUserId", status) VALUES ('organization', $1, $2, 'accepted') RETURNING id::text`, orgID, id)
	case models.TypeGroup:
		id = s.scan(t, `INSERT INTO groups ("orgId", name, slug) VALUES ($1, $2, $3) RETURNING id::text`, orgID, name, name+unique())
		s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "actorGroupId") VALUES ('organization', $1, $2) RETURNING id::text`, orgID, id)
	case models.TypeMachineIdentity:
		id = s.scan(t, `INSERT INTO identities (name, "orgId") VALUES ($1, $2) RETURNING id::text`, name, orgID)
		s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "actorIdentityId") VALUES ('organization', $1, $2) RETURNING id::text`, orgID, id)
	}
	return id
}

func (s seeder) AddToProject(t membertest.TB, orgID, projectID, actorID, role string) {
	membership := s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorUserId", "actorGroupId", "actorIdentityId")
		SELECT 'project', $1, $2, "actorUserId", "actorGroupId", "actorIdentityId" FROM memberships
		WHERE scope = 'organization' AND "scopeOrgId" = $1 AND $3 IN ("actorUserId", "actorGroupId", "actorIdentityId") RETURNING id::text`,
		orgID, projectID, actorID)
	s.scan(t, `INSERT INTO membership_roles ("membershipId", role) VALUES ($1, $2) RETURNING id::text`, membership, role)
}

func (s seeder) GrantOn(t membertest.TB, orgID, projectID, resourceType, resourceID, actorID string) {
	s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", "actorUserId", "actorGroupId", "actorIdentityId")
		SELECT 'resource', $1, $2, $3, $4, "actorUserId", "actorGroupId", "actorIdentityId" FROM memberships
		WHERE scope = 'organization' AND "scopeOrgId" = $1 AND $5 IN ("actorUserId", "actorGroupId", "actorIdentityId") RETURNING id::text`,
		orgID, projectID, resourceType, resourceID, actorID)
}

func (s seeder) NameInDelegation(t membertest.TB, orgID, projectID, identityID, subjectID string) string {
	delegation := s.scan(t, `INSERT INTO agent_vault_delegations ("projectId", "identityId", "membershipId", scope)
		SELECT $1::text, $2::uuid, id, 'selected' FROM memberships WHERE scope = 'project' AND "scopeProjectId" = $1::text AND "actorIdentityId" = $2::uuid
		RETURNING id::text`, projectID, identityID)
	s.scan(t, `INSERT INTO agent_vault_delegation_subjects ("delegationId", "membershipId")
		SELECT $1, id FROM memberships WHERE scope = 'project' AND "scopeProjectId" = $2 AND $3 IN ("actorUserId", "actorGroupId")
		RETURNING id::text`, delegation, projectID, subjectID)
	return delegation
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	membertest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{t: t, db: db})
}
