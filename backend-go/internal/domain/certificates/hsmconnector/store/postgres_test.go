//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/hsmconnector/store"
	hsmconnectortest "github.com/infisical/api/internal/domain/certificates/hsmconnector/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	hsmconnectortest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) hsmconnectortest.Fixture {
		t.Helper()
		project := pgtest.NewProject(t, db)
		var pool uuid.UUID
		if err := db.Primary().QueryRow(t.Context(), `
			INSERT INTO gateway_pools ("orgId", name)
			SELECT "orgId", 'pool' FROM projects WHERE id = $1 RETURNING id`, project).Scan(&pool); err != nil {
			t.Fatalf("insert gateway pool: %v", err)
		}
		return hsmconnectortest.Fixture{ProjectID: project, GatewayPoolID: pool}
	})
}
