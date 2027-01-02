//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/agentvault/mcpgateway/store"
	mcpgatewaytest "github.com/infisical/api/internal/domain/agentvault/mcpgateway/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	mcpgatewaytest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T, orgID string) mcpgatewaytest.Project {
		if orgID == "" {
			orgID = pgtest.NewOrg(t, db)
		}
		var id string
		slug := "av-" + uuid.NewString()
		if err := db.Primary().QueryRow(t.Context(), `INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'agent-vault') RETURNING id`,
			slug, orgID).Scan(&id); err != nil {
			t.Fatal(err)
		}
		return mcpgatewaytest.Project{ID: id, OrgID: orgID}
	})
}
