//go:build integration

package store_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/secretscanning/config/store"
	configtest "github.com/infisical/api/internal/domain/secretscanning/config/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	configtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) string { return pgtest.NewProject(t, db) })
}
