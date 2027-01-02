//go:build integration

package store_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/certificates/externalca/store"
	externalcatest "github.com/infisical/api/internal/domain/certificates/externalca/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	externalcatest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) string { return pgtest.NewProject(t, db) })
}
