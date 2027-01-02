//go:build integration

package store_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/certificates/certificate/store"
	certificatetest "github.com/infisical/api/internal/domain/certificates/certificate/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	certificatetest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) certificatetest.Fixture {
		t.Helper()
		project := pgtest.NewProject(t, db)
		var orgID uuid.UUID
		if err := db.Primary().QueryRow(t.Context(), `SELECT "orgId" FROM projects WHERE id = $1`, project).Scan(&orgID); err != nil {
			t.Fatalf("load project org: %v", err)
		}
		return certificatetest.Fixture{ProjectID: project, OrgID: orgID, MarkDeleted: func(t *testing.T, id uuid.UUID, at time.Time) {
			t.Helper()
			if _, err := db.Primary().Exec(t.Context(), `UPDATE certificates SET "deletedAt" = $2 WHERE id = $1`, id, at); err != nil {
				t.Fatalf("mark deleted: %v", err)
			}
		}, NewApplication: func(t *testing.T) uuid.UUID {
			t.Helper()
			var id uuid.UUID
			err := db.Primary().QueryRow(t.Context(), `INSERT INTO pki_applications ("projectId", name) VALUES ($1, $2) RETURNING id`,
				project, "app-"+uuid.NewString()[:8]).Scan(&id)
			if err != nil {
				t.Fatalf("create application: %v", err)
			}
			return id
		}}
	})
}
