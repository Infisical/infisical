//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmipserver/store"
	kmipservertest "github.com/infisical/api/internal/domain/kms/kmipserver/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	newOrg := func() uuid.UUID {
		var orgID uuid.UUID
		if err := db.Primary().QueryRow(t.Context(), `SELECT "orgId" FROM projects WHERE id = $1`, pgtest.NewProject(t, db)).Scan(&orgID); err != nil {
			t.Fatal(err)
		}
		return orgID
	}
	kmipservertest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), newOrg(), newOrg())
}
