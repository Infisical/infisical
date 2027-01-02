//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectkey/store"
	projectkeytest "github.com/infisical/api/internal/domain/platform/projectkey/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStoreContract(t *testing.T) {
	db := pgtest.New(t)
	projectkeytest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), projectkeytest.Fixtures{
		Project: func(t *testing.T) (string, uuid.UUID) {
			t.Helper()
			project := pgtest.NewProject(t, db)
			var org uuid.UUID
			require.NoError(t, db.Primary().QueryRow(t.Context(), `SELECT "orgId" FROM projects WHERE id = $1`, project).Scan(&org))
			return project, org
		},
		User: func(t *testing.T, publicKey string) uuid.UUID {
			t.Helper()
			id := uuid.New()
			_, err := db.Primary().Exec(t.Context(), `INSERT INTO users (id, username) VALUES ($1, $2)`, id, id.String())
			require.NoError(t, err)
			if publicKey != "" {
				_, err := db.Primary().Exec(t.Context(), `INSERT INTO user_encryption_keys ("userId", "publicKey") VALUES ($1, $2)`, id, publicKey)
				require.NoError(t, err)
			}
			return id
		},
	})
}
