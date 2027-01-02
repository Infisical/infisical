//go:build integration

package store_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/platform/machineidentity/store"
	machineidentitytest "github.com/infisical/api/internal/domain/platform/machineidentity/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStores_Contract(t *testing.T) {
	db := pgtest.New(t)
	conn := pgtx.PoolConn(db)
	machineidentitytest.RunStoreContract(t, machineidentitytest.Stores{
		Identities:   store.NewIdentityPostgres(conn),
		AccessTokens: store.NewAccessTokenPostgres(conn),
		Revocations:  store.NewRevocationPostgres(conn),
	}, func(t *testing.T) string { return pgtest.NewOrg(t, db) })
}
