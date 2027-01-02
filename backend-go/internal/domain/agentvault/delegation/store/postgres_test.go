//go:build integration

package store_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/delegation/store"
	delegationtest "github.com/infisical/api/internal/domain/agentvault/delegation/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct {
	t  *testing.T
	db pg.DB
}

func (s seeder) scan(t delegationtest.TB, query string, args ...any) string {
	t.Helper()
	var id string
	if err := s.db.Primary().QueryRow(context.Background(), query, args...).Scan(&id); err != nil {
		t.Fatalf("seed: %v", err)
	}
	return id
}

func unique() string { return fmt.Sprintf("%d", time.Now().UnixNano()) }

var actorColumn = map[delegationtest.Kind]string{
	delegationtest.KindUser: `"actorUserId"`, delegationtest.KindGroup: `"actorGroupId"`, delegationtest.KindIdentity: `"actorIdentityId"`,
}

func (s seeder) Scope(t delegationtest.TB) (string, string) {
	org := pgtest.NewOrg(s.t, s.db)
	slug := "av-" + unique()
	return org, s.scan(t, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'agent-vault') RETURNING id`, slug, org)
}

func (s seeder) Actor(t delegationtest.TB, orgID string, kind delegationtest.Kind, name string) string {
	var id string
	switch kind {
	case delegationtest.KindUser:
		id = s.scan(t, `INSERT INTO users (email, username) VALUES ($1, $1) RETURNING id::text`, name)
	case delegationtest.KindGroup:
		id = s.scan(t, `INSERT INTO groups ("orgId", name, slug) VALUES ($1, $2, $3) RETURNING id::text`, orgID, name, name+unique())
	case delegationtest.KindIdentity:
		id = s.scan(t, `INSERT INTO identities (name, "orgId") VALUES ($1, $2) RETURNING id::text`, name, orgID)
	}
	s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", `+actorColumn[kind]+`) VALUES ('organization', $1, $2) RETURNING id::text`, orgID, id)
	return id
}

func (s seeder) AddToProject(t delegationtest.TB, orgID, projectID string, kind delegationtest.Kind, actorID, role string) {
	membership := s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", `+actorColumn[kind]+`)
		VALUES ('project', $1, $2, $3) RETURNING id::text`, orgID, projectID, actorID)
	s.scan(t, `INSERT INTO membership_roles ("membershipId", role) VALUES ($1, $2) RETURNING id::text`, membership, role)
}

func (s seeder) AddToGroup(t delegationtest.TB, groupID, userID string) {
	s.scan(t, `INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2) RETURNING id::text`, userID, groupID)
}

func (s seeder) Bundle(t delegationtest.TB, projectID, name string) string {
	return s.scan(t, `INSERT INTO agent_vault_access_bundles ("projectId", name) VALUES ($1, $2) RETURNING id::text`, projectID, name)
}

func (s seeder) Service(t delegationtest.TB, projectID, name, bundleID string) string {
	id := s.scan(t, `INSERT INTO agent_vault_services ("projectId", name, "credentialType", "credentialConfig", "hostPattern")
		VALUES ($1, $2, 'bearer', '{}', 'api.example.com') RETURNING id::text`, projectID, name)
	if bundleID != "" {
		s.scan(t, `INSERT INTO agent_vault_access_bundle_services ("accessBundleId", "serviceId") VALUES ($1, $2) RETURNING id::text`, bundleID, id)
	}
	return id
}

func (s seeder) GrantGroup(t delegationtest.TB, orgID, projectID, resourceType, resourceID, groupID string) {
	s.scan(t, `INSERT INTO memberships (scope, "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", "actorGroupId")
		VALUES ('resource', $1, $2, $3, $4, $5) RETURNING id::text`, orgID, projectID, resourceType, resourceID, groupID)
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	delegationtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{t: t, db: db})
}
