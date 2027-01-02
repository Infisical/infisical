//go:build integration

package store_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/integrationauth/store"
	integrationauthtest "github.com/infisical/api/internal/domain/secretsmanager/integrationauth/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	integrationauthtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) string {
		return pgtest.NewProject(t, db)
	})
}
