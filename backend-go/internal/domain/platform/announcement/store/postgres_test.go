//go:build integration

package store_test

import (
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/announcement/store"
	announcementtest "github.com/infisical/api/internal/domain/platform/announcement/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	first, second := uuid.New(), uuid.New()
	now := time.Now().UTC().Truncate(time.Microsecond)
	_, err := db.Primary().Exec(t.Context(), `INSERT INTO users (id,username,"createdAt") VALUES (@first,'first',@now),(@second,'second',@now)`, pgx.NamedArgs{"first": first, "second": second, "now": now})
	require.NoError(t, err)
	announcementtest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), first, second, now)
}
