//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/mfa/store"
	mfatest "github.com/infisical/api/internal/domain/platform/mfa/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	mfatest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T) string {
		id := uuid.NewString()
		_, err := db.Primary().Exec(context.Background(),
			`INSERT INTO users (id, email, username, "authMethods") VALUES ($1, $2, $2, '{email}')`, id, id+"@example.com")
		require.NoError(t, err)
		return id
	})
}
