//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/usersession/store"
	usersessiontest "github.com/infisical/api/internal/domain/platform/usersession/testing"
	"github.com/infisical/api/internal/platform/pg"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func newUser(t *testing.T, db pg.DB) string {
	t.Helper()
	var id string
	err := db.Primary().QueryRow(context.Background(),
		`INSERT INTO users (username) VALUES ($1) RETURNING id::text`, "session-"+uuid.NewString()).Scan(&id)
	require.NoError(t, err)
	return id
}

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	usersessiontest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), newUser(t, db), newUser(t, db))
}
