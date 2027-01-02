//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/store"
	samlconfigtest "github.com/infisical/api/internal/domain/platform/userfederation/samlconfig/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	samlconfigtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)),
		uuid.MustParse(pgtest.NewOrg(t, db)), uuid.MustParse(pgtest.NewOrg(t, db)))
}
