//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/useraction/store"
	useractiontest "github.com/infisical/api/internal/domain/platform/useraction/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	ids := []string{uuid.NewString(), uuid.NewString()}
	for _, id := range ids {
		_, err := db.Primary().Exec(context.Background(), `INSERT INTO users (id, username) VALUES ($1, $2)`, id, id+"@example.com")
		require.NoError(t, err)
	}
	conn := pgtx.PoolConn(db)
	useractiontest.RunStoreContract(t, store.NewPostgres(conn), ids[0], ids[1])
}
