//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/proxyagent/store"
	proxyagenttest "github.com/infisical/api/internal/domain/agentvault/proxyagent/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	proxyagenttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) (uuid.UUID, string) {
		orgID := pgtest.NewOrg(t, db)
		var projectID string
		slug := "av-" + uuid.NewString()
		if err := db.Primary().QueryRow(t.Context(), `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'agent-vault') RETURNING id`,
			slug, orgID).Scan(&projectID); err != nil {
			t.Fatal(err)
		}
		var id uuid.UUID
		if err := db.Primary().QueryRow(t.Context(), `INSERT INTO agent_vault_proxies ("projectId", name, type, "tokenVersion", "pollInterval")
			VALUES ($1, $2, 'proxy', 1, 45) RETURNING id`, projectID, "p-"+uuid.NewString()[:8]).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return id, orgID
	})
}
