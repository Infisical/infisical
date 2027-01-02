//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/onetimetoken/store"
	onetimetokentest "github.com/infisical/api/internal/domain/platform/onetimetoken/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	ctx := context.Background()
	fx := onetimetokentest.Fixtures{UserID: uuid.NewString(), OtherUserID: uuid.NewString(), OrgID: uuid.NewString()}
	for _, id := range []string{fx.UserID, fx.OtherUserID} {
		_, err := db.Primary().Exec(ctx, `INSERT INTO users (id, username) VALUES ($1, $2)`, id, id+"@example.com")
		require.NoError(t, err)
	}
	_, err := db.Primary().Exec(ctx, `INSERT INTO organizations (id, name, slug) VALUES ($1, 'Acme', $2)`, fx.OrgID, "acme-"+fx.OrgID[:8])
	require.NoError(t, err)
	onetimetokentest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), fx)
}
