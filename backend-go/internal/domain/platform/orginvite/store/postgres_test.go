//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/orginvite/store"
	fixtures "github.com/infisical/api/internal/domain/platform/orginvite/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresContract(t *testing.T) {
	db := pgtest.New(t)
	org := uuid.New()
	_, err := db.Primary().Exec(t.Context(), `INSERT INTO organizations (id,name,slug) VALUES (@org,'Organization','organization')`, pgx.NamedArgs{"org": org})
	require.NoError(t, err)
	fixtures.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), org)
}
