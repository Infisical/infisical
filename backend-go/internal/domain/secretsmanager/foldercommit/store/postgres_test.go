//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/foldercommit/store"
	foldercommittest "github.com/infisical/api/internal/domain/secretsmanager/foldercommit/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	foldercommittest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), postgresFixtures(db))
}

func postgresFixtures(db pg.DB) foldercommittest.Fixtures {
	ctx := context.Background()
	return foldercommittest.Fixtures{
		NewEnv: func(t *testing.T) foldercommittest.Env {
			env := foldercommittest.Env{ProjectID: pgtest.NewProject(t, db)}
			require.NoError(t, db.Primary().QueryRow(ctx, `INSERT INTO project_environments (name, slug, position, "projectId")
				VALUES ('Dev', @slug, 1, @projectId) RETURNING id`, pgx.NamedArgs{"slug": "dev-" + uuid.NewString()[:8], "projectId": env.ProjectID}).Scan(&env.EnvID))
			require.NoError(t, db.Primary().QueryRow(ctx, `INSERT INTO secret_folders (name, "envId", version) VALUES ('root', @envId, 1) RETURNING id`,
				pgx.NamedArgs{"envId": env.EnvID}).Scan(&env.RootID))
			return env
		},
		AddFolder: func(t *testing.T, env foldercommittest.Env, parentID uuid.UUID, name string) (uuid.UUID, uuid.UUID) {
			var folderID, versionID uuid.UUID
			require.NoError(t, db.Primary().QueryRow(ctx, `INSERT INTO secret_folders (name, "envId", "parentId", version) VALUES (@name, @envId, @parentId, 1) RETURNING id`,
				pgx.NamedArgs{"name": name, "envId": env.EnvID, "parentId": parentID}).Scan(&folderID))
			require.NoError(t, db.Primary().QueryRow(ctx, `INSERT INTO secret_folder_versions (name, version, "envId", "folderId") VALUES (@name, 1, @envId, @folderId) RETURNING id`,
				pgx.NamedArgs{"name": name, "envId": env.EnvID, "folderId": folderID}).Scan(&versionID))
			return folderID, versionID
		},
		AddSecretVersion: func(t *testing.T, folderID, secretID uuid.UUID, key string, n int, shared bool) (uuid.UUID, uuid.UUID) {
			secretType := "shared"
			if !shared {
				secretType = "personal"
			}
			if secretID == uuid.Nil {
				require.NoError(t, db.Primary().QueryRow(ctx, `INSERT INTO secrets_v2 (key, version, type, "folderId") VALUES (@key, @n, @type, @folderId) RETURNING id`,
					pgx.NamedArgs{"key": key, "n": n, "type": secretType, "folderId": folderID}).Scan(&secretID))
			}
			var versionID uuid.UUID
			require.NoError(t, db.Primary().QueryRow(ctx, `INSERT INTO secret_versions_v2 (key, version, type, "secretId", "folderId") VALUES (@key, @n, @type, @secretId, @folderId) RETURNING id`,
				pgx.NamedArgs{"key": key, "n": n, "type": secretType, "secretId": secretID, "folderId": folderID}).Scan(&versionID))
			return secretID, versionID
		},
	}
}
