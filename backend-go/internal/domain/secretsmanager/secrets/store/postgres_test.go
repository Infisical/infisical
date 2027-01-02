//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/store"
	secretstest "github.com/infisical/api/internal/domain/secretsmanager/secrets/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	secretstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) secretstest.Folder {
		return newFolder(t, db)
	})
}

func newFolder(t *testing.T, db pg.DB) secretstest.Folder {
	t.Helper()
	ctx := t.Context()
	project := pgtest.NewProject(t, db)
	var folder secretstest.Folder
	var envID uuid.UUID
	if err := db.Primary().QueryRow(ctx,
		`INSERT INTO project_environments (name, slug, position, "projectId") VALUES ('Dev', 'dev', 1, $1) RETURNING id`,
		project).Scan(&envID); err != nil {
		t.Fatal(err)
	}
	if err := db.Primary().QueryRow(ctx,
		`INSERT INTO secret_folders (name, "envId") VALUES ('root', $1) RETURNING id`, envID).Scan(&folder.ID); err != nil {
		t.Fatal(err)
	}
	for _, slug := range []string{"a", "b"} {
		var tagID uuid.UUID
		if err := db.Primary().QueryRow(ctx,
			`INSERT INTO secret_tags (slug, color, "projectId") VALUES ($1, '#fff', $2) RETURNING id`, slug, project).Scan(&tagID); err != nil {
			t.Fatal(err)
		}
		folder.TagIDs = append(folder.TagIDs, tagID)
	}
	if err := db.Primary().QueryRow(ctx,
		`INSERT INTO users (username) VALUES ($1) RETURNING id`, "user-"+uuid.NewString()).Scan(&folder.UserID); err != nil {
		t.Fatal(err)
	}
	return folder
}
