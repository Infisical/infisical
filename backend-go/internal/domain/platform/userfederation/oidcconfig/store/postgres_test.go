//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/store"
	oidcconfigtest "github.com/infisical/api/internal/domain/platform/userfederation/oidcconfig/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	oidcconfigtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)),
		uuid.MustParse(pgtest.NewOrg(t, db)), uuid.MustParse(pgtest.NewOrg(t, db)))
}
