//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/useraccount/store"
	useraccounttest "github.com/infisical/api/internal/domain/platform/useraccount/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	ctx := context.Background()
	user, keys := useraccounttest.ContractUser(uuid.NewString())
	_, err := db.Primary().Exec(ctx,
		`INSERT INTO users (id, email, username, "hashedPassword", "authMethods") VALUES ($1, $2, $3, $4, $5)`,
		user.ID, user.Email, user.Username, user.HashedPassword, user.AuthMethods)
	require.NoError(t, err)
	_, err = db.Primary().Exec(ctx, `INSERT INTO user_encryption_keys ("userId", "publicKey") VALUES ($1, $2)`, user.ID, keys.PublicKey)
	require.NoError(t, err)

	useraccounttest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), user.ID)
}

func TestPostgresStore_HasAlias(t *testing.T) {
	db := pgtest.New(t)
	ctx := context.Background()
	user, _ := useraccounttest.ContractUser(uuid.NewString())
	_, err := db.Primary().Exec(ctx,
		`INSERT INTO users (id, email, username, "authMethods") VALUES ($1, $2, $3, $4)`,
		user.ID, user.Email, user.Username, user.AuthMethods)
	require.NoError(t, err)
	_, err = db.Primary().Exec(ctx, `INSERT INTO user_aliases ("userId", "aliasType", "externalId") VALUES ($1, 'oidc', 'sub-1')`, user.ID)
	require.NoError(t, err)
	s := store.NewPostgres(pgtx.PoolConn(db))

	hasOIDC, err := s.HasAlias(ctx, user.ID, "oidc")
	require.NoError(t, err)
	require.True(t, hasOIDC)
	hasSAML, err := s.HasAlias(ctx, user.ID, "saml")
	require.NoError(t, err)
	require.False(t, hasSAML)
}
