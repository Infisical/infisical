//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/store"
	dynamicsecrettest "github.com/infisical/api/internal/domain/secretsmanager/dynamicsecret/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	dynamicsecrettest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) dynamicsecrettest.Folder {
		return newFolder(t, db)
	})
}

func newFolder(t *testing.T, db pg.DB) dynamicsecrettest.Folder {
	t.Helper()
	projectID := pgtest.NewProject(t, db)
	var folder dynamicsecrettest.Folder
	err := db.Primary().QueryRow(t.Context(), `
		WITH env AS (
			INSERT INTO project_environments (name, slug, position, "projectId") VALUES ('Dev', 'dev', 1, $1) RETURNING id
		), folder AS (
			INSERT INTO secret_folders (name, "envId") SELECT 'root', id FROM env RETURNING id
		)
		SELECT p."orgId", folder.id FROM projects p, folder WHERE p.id = $1`, projectID).Scan(&folder.OrgID, &folder.ID)
	if err != nil {
		t.Fatalf("newFolder: %v", err)
	}
	if folder.ID == uuid.Nil {
		t.Fatal("newFolder: no folder")
	}
	return folder
}
