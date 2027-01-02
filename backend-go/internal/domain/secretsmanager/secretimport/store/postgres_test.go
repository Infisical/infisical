//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secretimport/store"
	secretimporttest "github.com/infisical/api/internal/domain/secretsmanager/secretimport/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	secretimporttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) (uuid.UUID, store.SourceEnv) {
		ctx := context.Background()
		projectID := pgtest.NewProject(t, db)
		src := store.SourceEnv{Slug: "dev-" + uuid.NewString()[:8], Name: "Dev", ProjectID: projectID}
		require.NoError(t, db.Primary().QueryRow(ctx, `INSERT INTO project_environments (name, slug, position, "projectId")
			VALUES (@name, @slug, 1, @projectId) RETURNING id`, pgx.NamedArgs{"name": src.Name, "slug": src.Slug, "projectId": projectID}).Scan(&src.ID))
		var folderID uuid.UUID
		require.NoError(t, db.Primary().QueryRow(ctx, `INSERT INTO secret_folders (name, "envId", version) VALUES ('root', @envId, 1) RETURNING id`,
			pgx.NamedArgs{"envId": src.ID}).Scan(&folderID))
		return folderID, src
	})
}
