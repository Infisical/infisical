//go:build integration

package store_test

import (
	"github.com/infisical/api/internal/platform/pg/pgtx"
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/secrettag/store"
	secrettagtest "github.com/infisical/api/internal/domain/secretsmanager/secrettag/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	secrettagtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) string { return pgtest.NewProject(t, db) })
}
