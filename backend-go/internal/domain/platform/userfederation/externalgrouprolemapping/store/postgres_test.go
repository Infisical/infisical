//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/store"
	mappingtest "github.com/infisical/api/internal/domain/platform/userfederation/externalgrouprolemapping/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	runner := pgtx.NewRunner(db, store.NewPostgres)
	mappingtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), runner, func(t *testing.T) uuid.UUID {
		return uuid.MustParse(pgtest.NewOrg(t, db))
	})
}
