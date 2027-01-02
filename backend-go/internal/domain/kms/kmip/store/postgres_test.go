//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/kms/kmip/store"
	kmiptest "github.com/infisical/api/internal/domain/kms/kmip/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	kmiptest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) (string, uuid.UUID) {
		projectID := pgtest.NewProject(t, db)
		var orgID uuid.UUID
		if err := db.Primary().QueryRow(t.Context(), `SELECT "orgId" FROM projects WHERE id = $1`, projectID).Scan(&orgID); err != nil {
			t.Fatal(err)
		}
		return projectID, orgID
	})
}
