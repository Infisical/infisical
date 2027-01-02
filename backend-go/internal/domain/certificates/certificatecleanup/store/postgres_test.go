//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificatecleanup/store"
	certificatecleanuptest "github.com/infisical/api/internal/domain/certificates/certificatecleanup/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	certificatecleanuptest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) string {
		t.Helper()
		org := pgtest.NewOrg(t, db)
		slug := "p-" + uuid.NewString()[:8]
		var projectID string
		if err := db.Primary().QueryRow(t.Context(),
			`INSERT INTO projects (name, slug, "orgId", type) VALUES ($1, $1, $2, 'cert-manager') RETURNING id`,
			slug, org).Scan(&projectID); err != nil {
			t.Fatalf("insert project: %v", err)
		}
		return projectID
	})
}
