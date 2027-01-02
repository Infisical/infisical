//go:build integration

package store_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/iac/iacmanagement/store"
	iacmanagementtest "github.com/infisical/api/internal/domain/iac/iacmanagement/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func insertID(t *testing.T, db pg.DB, sql string, args ...any) string {
	t.Helper()
	var id string
	if err := db.Primary().QueryRow(t.Context(), sql, args...).Scan(&id); err != nil {
		t.Fatal(err)
	}
	return id
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	iacmanagementtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), iacmanagementtest.Fixtures{
		NewProject: func(t *testing.T) (string, string) {
			projectID := pgtest.NewProject(t, db)
			return projectID, insertID(t, db, `SELECT "orgId"::text FROM projects WHERE id = $1`, projectID)
		},
		NewGateway: func(t *testing.T, orgID string) string {
			return insertID(t, db, `INSERT INTO gateways_v2 ("orgId", name) VALUES ($1, 'gateway-' || gen_random_uuid())
				RETURNING id::text`, orgID)
		},
		NewAppConnection: func(t *testing.T, orgID string) string {
			return insertID(t, db, `INSERT INTO app_connections (name, app, method, "encryptedCredentials", "orgId")
				VALUES ('github-' || left(gen_random_uuid()::text, 8), 'github', 'app', '\x00', $1) RETURNING id::text`, orgID)
		},
		MarkProjectDeleted: func(t *testing.T, projectID string) {
			if _, err := db.Primary().Exec(t.Context(), `UPDATE projects SET "deleteAfter" = NOW() WHERE id = $1`, projectID); err != nil {
				t.Fatal(err)
			}
		},
	})
}
