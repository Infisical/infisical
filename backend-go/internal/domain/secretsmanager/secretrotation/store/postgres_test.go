//go:build integration

package store_test

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretrotation/store"
	secretrotationtest "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newPlace(t *testing.T, db pg.DB) secretrotationtest.Place {
	t.Helper()
	ctx := t.Context()
	projectID := pgtest.NewProject(t, db)
	var orgID, envID, rootID, folderID, connectionID uuid.UUID
	if err := db.Primary().QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = $1`, projectID).Scan(&orgID); err != nil {
		t.Fatal(err)
	}
	slug := "env-" + time.Now().Format("150405.000000")
	if err := db.Primary().QueryRow(ctx,
		`INSERT INTO project_environments (name, slug, position, "projectId") VALUES ('Development', $1, 1, $2) RETURNING id`,
		slug, projectID).Scan(&envID); err != nil {
		t.Fatal(err)
	}
	if err := db.Primary().QueryRow(ctx, `INSERT INTO secret_folders (name, "envId") VALUES ('root', $1) RETURNING id`, envID).Scan(&rootID); err != nil {
		t.Fatal(err)
	}
	if err := db.Primary().QueryRow(ctx,
		`INSERT INTO secret_folders (name, "envId", "parentId") VALUES ('app', $1, $2) RETURNING id`, envID, rootID).Scan(&folderID); err != nil {
		t.Fatal(err)
	}
	if err := db.Primary().QueryRow(ctx,
		`INSERT INTO app_connections (name, app, method, "encryptedCredentials", "orgId") VALUES ('pg', 'postgres', 'username-and-password', '\x00', $1) RETURNING id`,
		orgID).Scan(&connectionID); err != nil {
		t.Fatal(err)
	}
	return secretrotationtest.Place{
		Location: models.Location{
			ProjectID: projectID, EnvID: envID, EnvSlug: slug, EnvName: "Development", FolderID: folderID, FolderPath: "/app",
		},
		Connection: models.Connection{ID: connectionID, Name: "pg", App: "postgres", OrgID: orgID},
	}
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	secretrotationtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)),
		func(t *testing.T) secretrotationtest.Place { return newPlace(t, db) },
		func(t *testing.T, place secretrotationtest.Place) uuid.UUID {
			var id uuid.UUID
			if err := db.Primary().QueryRow(t.Context(),
				`INSERT INTO secrets_v2 (key, "folderId") VALUES ('DB_USER', $1) RETURNING id`, place.Location.FolderID).Scan(&id); err != nil {
				t.Fatal(err)
			}
			return id
		})
}
