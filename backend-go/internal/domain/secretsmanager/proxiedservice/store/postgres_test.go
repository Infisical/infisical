//go:build integration

package store_test

import (
	"testing"

	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/store"
	proxiedservicetest "github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	s := store.NewPostgres(pgtx.PoolConn(db))

	proxiedservicetest.RunStoreContract(t, s, proxiedservicetest.Fixtures{
		NewFolder: func(t *testing.T) (string, string, string) {
			t.Helper()
			projectID := pgtest.NewProject(t, db)
			var folderID string
			err := db.Primary().QueryRow(t.Context(), `
				WITH env AS (
					INSERT INTO project_environments (name, slug, position, "projectId") VALUES ('Development', 'dev', 1, $1) RETURNING id
				)
				INSERT INTO secret_folders (name, "envId") SELECT 'root', id FROM env RETURNING id::text`, projectID).Scan(&folderID)
			if err != nil {
				t.Fatalf("insert folder: %v", err)
			}
			return folderID, projectID, "dev"
		},
		SeedService: func(t *testing.T, folderID, _, _, name, hostPattern string) string {
			t.Helper()
			var id string
			err := db.Primary().QueryRow(t.Context(),
				`INSERT INTO proxied_services (name, "hostPattern", "folderId") VALUES ($1, $2, $3) RETURNING id::text`,
				name, hostPattern, folderID).Scan(&id)
			if err != nil {
				t.Fatalf("insert proxied service: %v", err)
			}
			return id
		},
	})

	t.Run("hides a service whose environment is scheduled for deletion", func(t *testing.T) {
		projectID := pgtest.NewProject(t, db)
		var id, folderID string
		err := db.Primary().QueryRow(t.Context(), `
			WITH env AS (
				INSERT INTO project_environments (name, slug, position, "projectId", "deleteAfter")
				VALUES ('Old', 'old', 1, $1, NOW()) RETURNING id
			), folder AS (
				INSERT INTO secret_folders (name, "envId") SELECT 'root', id FROM env RETURNING id
			)
			INSERT INTO proxied_services (name, "hostPattern", "folderId") SELECT 'stripe', 'api.stripe.com', id FROM folder
			RETURNING id::text, "folderId"::text`, projectID).Scan(&id, &folderID)
		if err != nil {
			t.Fatalf("insert: %v", err)
		}
		if got, err := s.FindByID(t.Context(), id); got != nil || err != nil {
			t.Fatalf("FindByID = %v, %v", got, err)
		}
		if got, err := s.ListByFolder(t.Context(), folderID); len(got) != 0 || err != nil {
			t.Fatalf("ListByFolder = %v, %v", got, err)
		}
	})
}
