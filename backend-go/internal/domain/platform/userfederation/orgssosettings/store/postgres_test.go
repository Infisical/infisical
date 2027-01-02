//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/store"
	orgssosettingstest "github.com/infisical/api/internal/domain/platform/userfederation/orgssosettings/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	orgssosettingstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) uuid.UUID {
		return uuid.MustParse(pgtest.NewOrg(t, db))
	})
}
