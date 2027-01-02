//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/appconnection/store"
	appconnectiontest "github.com/infisical/api/internal/domain/platform/appconnection/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresRotationStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	conn := pgtx.PoolConn(db)
	appconnectiontest.RunRotationStoreContract(t, store.NewPostgres(conn), store.NewRotationPostgres(conn), uuid.MustParse(pgtest.NewOrg(t, db)))
}
