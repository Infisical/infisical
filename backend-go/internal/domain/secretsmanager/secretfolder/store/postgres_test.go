//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secretfolder/store"
	secretfoldertest "github.com/infisical/api/internal/domain/secretsmanager/secretfolder/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	secretfoldertest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) (uuid.UUID, uuid.UUID) {
		ctx := context.Background()
		projectID := pgtest.NewProject(t, db)
		var envID, rootID uuid.UUID
		require.NoError(t, db.Primary().QueryRow(ctx, `INSERT INTO project_environments (name, slug, position, "projectId")
			VALUES ('Dev', @slug, 1, @projectId) RETURNING id`, pgx.NamedArgs{"slug": "dev-" + uuid.NewString()[:8], "projectId": projectID}).Scan(&envID))
		require.NoError(t, db.Primary().QueryRow(ctx, `INSERT INTO secret_folders (name, "envId", version) VALUES ('root', @envId, 1) RETURNING id`,
			pgx.NamedArgs{"envId": envID}).Scan(&rootID))
		return envID, rootID
	})
}
