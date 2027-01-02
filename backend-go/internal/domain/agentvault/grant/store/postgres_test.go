//go:build integration

package store_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/grant/models"
	"github.com/infisical/api/internal/domain/agentvault/grant/store"
	granttest "github.com/infisical/api/internal/domain/agentvault/grant/testing"
	member "github.com/infisical/api/internal/domain/agentvault/member/models"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct {
	t  *testing.T
	db pg.DB
}

func (s seeder) scan(t granttest.TB, query string, args ...any) string {
	t.Helper()
	var id string
	if err := s.db.Primary().QueryRow(context.Background(), query, args...).Scan(&id); err != nil {
		t.Fatalf("seed: %v", err)
	}
	return id
}

func unique() string { return fmt.Sprintf("%d", time.Now().UnixNano()) }

func (s seeder) Scope(t granttest.TB) (string, string) {
	org := pgtest.NewOrg(s.t, s.db)
	slug := "av-" + unique()
	return org, s.scan(t, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'agent-vault') RETURNING id`, slug, org)
}

func (s seeder) OrgActor(t granttest.TB, orgID string, kind member.Type, name string) string {
	var id string
	switch kind {
	case member.TypeUser:
		id = s.scan(t, `INSERT INTO users (email, username) VALUES ($1, $1) RETURNING id::text`, name)
		s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "actorUserId", status) VALUES ('organization', $1, $2, 'accepted') RETURNING id::text`, orgID, id)
	case member.TypeGroup:
		id = s.scan(t, `INSERT INTO groups ("orgId", name, slug) VALUES ($1, $2, $3) RETURNING id::text`, orgID, name, name+unique())
		s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "actorGroupId") VALUES ('organization', $1, $2) RETURNING id::text`, orgID, id)
	case member.TypeMachineIdentity:
		id = s.scan(t, `INSERT INTO identities (name, "orgId") VALUES ($1, $2) RETURNING id::text`, name, orgID)
		s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "actorIdentityId") VALUES ('organization', $1, $2) RETURNING id::text`, orgID, id)
	}
	return id
}

func (s seeder) AddToProject(t granttest.TB, orgID, projectID, actorID, role string) {
	membership := s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "actorUserId", "actorGroupId", "actorIdentityId")
		SELECT 'project', $1, $2, "actorUserId", "actorGroupId", "actorIdentityId" FROM memberships
		WHERE scope = 'organization' AND "scopeOrgId" = $1 AND $3 IN ("actorUserId", "actorGroupId", "actorIdentityId") RETURNING id::text`,
		orgID, projectID, actorID)
	s.scan(t, `INSERT INTO membership_roles ("membershipId", role) VALUES ($1, $2) RETURNING id::text`, membership, role)
}

func (s seeder) AddToGroup(t granttest.TB, groupID, actorID string) {
	s.scan(t, `INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2) RETURNING id::text`, actorID, groupID)
}

func (s seeder) Resource(t granttest.TB, projectID string, kind models.Kind, name string) string {
	if kind == models.KindService {
		return s.scan(t, `INSERT INTO agent_vault_services ("projectId", name, "credentialType", "credentialConfig", "hostPattern")
			VALUES ($1, $2, 'bearer', '{}', 'api.example.com') RETURNING id::text`, projectID, name)
	}
	return s.scan(t, `INSERT INTO agent_vault_skills ("projectId", name, description) VALUES ($1, $2, '') RETURNING id::text`, projectID, name)
}

func (s seeder) Bundle(t granttest.TB, projectID, name, resourceID string) string {
	bundle := s.scan(t, `INSERT INTO agent_vault_access_bundles ("projectId", name) VALUES ($1, $2) RETURNING id::text`, projectID, name)
	s.scan(t, `INSERT INTO agent_vault_access_bundle_services ("accessBundleId", "serviceId") VALUES ($1, $2) RETURNING id::text`, bundle, resourceID)
	return bundle
}

func (s seeder) GrantBundle(t granttest.TB, orgID, projectID, bundleID, actorID string) {
	s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", "actorUserId", "actorGroupId", "actorIdentityId")
		SELECT 'resource', $1, $2, 'agent-vault-access-bundle', $3, "actorUserId", "actorGroupId", "actorIdentityId" FROM memberships
		WHERE scope = 'organization' AND "scopeOrgId" = $1 AND $4 IN ("actorUserId", "actorGroupId", "actorIdentityId") RETURNING id::text`,
		orgID, projectID, bundleID, actorID)
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	granttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{t: t, db: db})
}
