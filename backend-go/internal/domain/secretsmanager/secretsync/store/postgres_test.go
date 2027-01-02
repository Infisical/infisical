//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/models"
	"github.com/infisical/api/internal/domain/secretsmanager/secretsync/store"
	secretsynctest "github.com/infisical/api/internal/domain/secretsmanager/secretsync/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newSource(t *testing.T, db pg.DB) secretsynctest.Source {
	t.Helper()
	ctx := t.Context()
	src := secretsynctest.Source{ProjectID: pgtest.NewProject(t, db)}
	src.Environment = models.Environment{Name: "Production", Slug: "prod"}
	src.Folder = models.Folder{Path: "/"}
	src.Connection = models.Connection{Name: "aws-conn", App: "aws"}
	q := db.Primary()
	if err := q.QueryRow(ctx, `INSERT INTO project_environments (name, slug, position, "projectId") VALUES ($1, $2, 1, $3) RETURNING id`,
		src.Environment.Name, src.Environment.Slug, src.ProjectID).Scan(&src.Environment.ID); err != nil {
		t.Fatal(err)
	}
	if err := q.QueryRow(ctx, `INSERT INTO secret_folders (name, "envId") VALUES ('root', $1) RETURNING id`,
		src.Environment.ID).Scan(&src.Folder.ID); err != nil {
		t.Fatal(err)
	}
	if err := q.QueryRow(ctx, `SELECT "orgId" FROM projects WHERE id = $1`, src.ProjectID).Scan(&src.Connection.OrgID); err != nil {
		t.Fatal(err)
	}
	src.Connection.ID = uuid.New()
	if _, err := q.Exec(ctx, `INSERT INTO app_connections (id, name, app, method, "encryptedCredentials", "orgId") VALUES ($1, $2, $3, 'access-key', '\x00', $4)`,
		src.Connection.ID, src.Connection.Name, src.Connection.App, src.Connection.OrgID); err != nil {
		t.Fatal(err)
	}
	return src
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	secretsynctest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) secretsynctest.Source {
		return newSource(t, db)
	})
}
