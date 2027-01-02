//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/store"
	githuborgsynctest "github.com/infisical/api/internal/domain/platform/userfederation/githuborgsync/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	githuborgsynctest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), githuborgsynctest.Fixtures{
		OrgA: uuid.MustParse(pgtest.NewOrg(t, db)), OrgB: uuid.MustParse(pgtest.NewOrg(t, db)),
	})
}
