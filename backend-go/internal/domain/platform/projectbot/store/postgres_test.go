//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectbot/store"
	projectbottest "github.com/infisical/api/internal/domain/platform/projectbot/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	projectbottest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), projectbottest.Fixtures{
		ProjectID: func(t *testing.T) string { return pgtest.NewProject(t, db) },
		Sender: func(t *testing.T) (uuid.UUID, string) {
			t.Helper()
			id, pub := uuid.New(), "sender public key"
			_, err := db.Primary().Exec(t.Context(), `INSERT INTO users (id, username) VALUES ($1, $2)`, id, id.String())
			require.NoError(t, err)
			_, err = db.Primary().Exec(t.Context(), `INSERT INTO user_encryption_keys ("userId", "publicKey") VALUES ($1, $2)`, id, pub)
			require.NoError(t, err)
			return id, pub
		},
	})
}
