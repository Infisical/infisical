//go:build integration

package store_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/platform/accesstokenqueue/store"
	accesstokenqueuetest "github.com/infisical/api/internal/domain/platform/accesstokenqueue/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	accesstokenqueuetest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) string {
		t.Helper()
		var id string
		err := db.Primary().QueryRow(t.Context(), `
			INSERT INTO service_tokens (name, scopes, permissions, "secretHash", "createdBy", "projectId")
			VALUES ('contract', '[]'::jsonb, ARRAY['read'], 'hash', 'contract', $1) RETURNING id`,
			pgtest.NewProject(t, db)).Scan(&id)
		if err != nil {
			t.Fatalf("insert service token: %v", err)
		}
		return id
	})
}
