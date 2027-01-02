//go:build integration

package store_test

import (
	"context"
	"fmt"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/hook/store"
	hooktest "github.com/infisical/api/internal/domain/agentvault/hook/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type seeder struct {
	t  *testing.T
	db pg.DB
}

func unique() string { return fmt.Sprintf("%d", time.Now().UnixNano()) }

func (s seeder) scan(t hooktest.TB, query string, args ...any) string {
	t.Helper()
	var id string
	if err := s.db.Primary().QueryRow(context.Background(), query, args...).Scan(&id); err != nil {
		t.Fatalf("seed: %v", err)
	}
	return id
}

func (s seeder) Project(t hooktest.TB) string {
	org := pgtest.NewOrg(s.t, s.db)
	slug := "av-" + unique()
	return s.scan(t, `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'agent-vault') RETURNING id`, slug, org)
}

func (s seeder) Bundle(t hooktest.TB, projectID string) string {
	return s.scan(t, `INSERT INTO agent_vault_access_bundles ("projectId", name) VALUES ($1, $2) RETURNING id::text`, projectID, "b-"+unique())
}

func (s seeder) Service(t hooktest.TB, seed hooktest.ServiceSeed) uuid.UUID {
	id := uuid.MustParse(s.scan(t, `INSERT INTO agent_vault_services ("projectId", name, type, "hostPattern", "credentialType", "credentialConfig", "hookId")
		VALUES ($1, $2, 'http', 'api.example.com', 'passthrough', '{}'::jsonb, $3) RETURNING id::text`, seed.ProjectID, seed.Name, seed.HookID))
	if seed.BundleID != "" {
		s.scan(t, `INSERT INTO agent_vault_access_bundle_services ("accessBundleId", "serviceId") VALUES ($1, $2) RETURNING id::text`, seed.BundleID, id)
	}
	return id
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	hooktest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), seeder{t: t, db: db})
}
