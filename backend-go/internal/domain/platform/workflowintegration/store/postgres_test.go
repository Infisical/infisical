//go:build integration

package store_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/platform/workflowintegration/store"
	workflowintegrationtest "github.com/infisical/api/internal/domain/platform/workflowintegration/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	workflowintegrationtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), workflowintegrationtest.Orgs{
		NewOrg: func(t *testing.T) string { return pgtest.NewOrg(t, db) },
		NewSubOrg: func(t *testing.T, rootOrgID string) string {
			sub := pgtest.NewOrg(t, db)
			if _, err := db.Primary().Exec(t.Context(),
				`UPDATE organizations SET "rootOrgId" = $1, "parentOrgId" = $1 WHERE id = $2`, rootOrgID, sub); err != nil {
				t.Fatal(err)
			}
			return sub
		},
	})
}
