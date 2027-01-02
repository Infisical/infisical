//go:build integration

package store_test

import (
	"testing"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/stretchr/testify/require"

	accesscontrol "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/suborg/store"
	suborgtest "github.com/infisical/api/internal/domain/platform/suborg/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	root, user, identity := uuid.New(), uuid.New(), uuid.New()
	_, err := db.Primary().Exec(t.Context(), `INSERT INTO organizations(id,name,slug) VALUES (@root,'Root','root')`, pgx.NamedArgs{"root": root})
	require.NoError(t, err)
	_, err = db.Primary().Exec(t.Context(), `INSERT INTO users (id,username) VALUES (@id,@username)`, pgx.NamedArgs{"id": user, "username": user.String()})
	require.NoError(t, err)
	_, err = db.Primary().Exec(t.Context(), `INSERT INTO identities (id,name,"orgId") VALUES (@id,'Test identity',@org)`,
		pgx.NamedArgs{"id": identity, "org": root})
	require.NoError(t, err)
	st := store.NewPostgres(pgtx.PoolConn(db))
	t.Run("user", func(t *testing.T) {
		suborgtest.RunStoreContract(t, st, root, accesscontrol.Actor{Kind: accesscontrol.ActorUser, ID: user})
	})
	t.Run("identity", func(t *testing.T) {
		suborgtest.RunStoreContract(t, st, root, accesscontrol.Actor{Kind: accesscontrol.ActorIdentity, ID: identity})
	})
}
