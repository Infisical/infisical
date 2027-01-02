//go:build integration

package store_test

import (
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/agentvault/store"
	agentvaulttest "github.com/infisical/api/internal/domain/agentvault/agentvault/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct{ db pg.DB }

func unique() string { return fmt.Sprintf("%d", time.Now().UnixNano()) }

func (s seeder) insert(t *testing.T, query string, args ...any) string {
	t.Helper()
	var id string
	if err := s.db.Primary().QueryRow(t.Context(), query, args...).Scan(&id); err != nil {
		t.Fatalf("seed %q: %v", query, err)
	}
	return id
}

func (s seeder) Org(t *testing.T) uuid.UUID {
	return uuid.MustParse(pgtest.NewOrg(t, s.db))
}

func (s seeder) Project(t *testing.T, orgID uuid.UUID, kind string, original, deleted bool) string {
	var deleteAfter *time.Time
	if deleted {
		at := time.Now().Add(time.Hour)
		deleteAfter = &at
	}
	slug := "av-" + unique()
	return s.insert(t, `INSERT INTO projects (name, slug, "orgId", type, "isAgentVaultOriginal", "deleteAfter")
		VALUES ($1, $1, $2, $3, $4, $5) RETURNING id`, slug, orgID, kind, original, deleteAfter)
}

func (s seeder) Resource(t *testing.T, resource store.Resource, projectID string, inline bool, proxyType string) string {
	name := "r-" + unique()
	switch resource {
	case store.ResourceAccessBundle:
		return s.insert(t, `INSERT INTO agent_vault_access_bundles ("projectId", name) VALUES ($1, $2) RETURNING id::text`, projectID, name)
	case store.ResourceProxy:
		hosting := "self-hosted"
		if proxyType == "mcp-gateway" {
			hosting = "managed"
		}
		return s.insert(t, `INSERT INTO agent_vault_proxies ("projectId", name, type, hosting) VALUES ($1, $2, $3, $4) RETURNING id::text`,
			projectID, name, proxyType, hosting)
	}
	t.Fatalf("seeder: unsupported resource %s", resource)
	return ""
}

func (s seeder) User(t *testing.T) uuid.UUID {
	return uuid.MustParse(s.insert(t, `INSERT INTO users (username, email) VALUES ($1, $1) RETURNING id::text`, "u-"+unique()+"@example.com"))
}

func (s seeder) Group(t *testing.T, orgID uuid.UUID, members ...uuid.UUID) uuid.UUID {
	slug := "g-" + unique()
	id := uuid.MustParse(s.insert(t, `INSERT INTO groups ("orgId", name, slug) VALUES ($1, $2, $2) RETURNING id::text`, orgID, slug))
	for _, member := range members {
		s.insert(t, `INSERT INTO user_group_membership ("userId", "groupId") VALUES ($1, $2) RETURNING id::text`, member, id)
	}
	return id
}

func (s seeder) Grant(t *testing.T, in agentvaulttest.GrantSeed) {
	var user, group *uuid.UUID
	if in.GroupID != nil {
		group = in.GroupID
	} else {
		user = &in.UserID
	}
	s.insert(t, `INSERT INTO memberships (scope, "actorUserId", "actorGroupId", "scopeOrgId", "scopeProjectId", "scopeResourceType", "scopeResourceId", "isActive")
		VALUES ('resource', $1, $2, $3, $4, $5, $6, $7) RETURNING id::text`,
		user, group, in.OrgID, in.ProjectID, in.ResourceType, in.ResourceID, in.IsActive)
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	agentvaulttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{db: db})
}
