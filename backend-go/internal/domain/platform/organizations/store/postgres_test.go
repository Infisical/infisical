//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/organizations/store"
	organizationstest "github.com/infisical/api/internal/domain/platform/organizations/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	organizationstest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), func(t *testing.T, seed organizationstest.Seed) uuid.UUID {
		var rootOrgID *uuid.UUID
		if seed.RootOrgID != uuid.Nil {
			rootOrgID = &seed.RootOrgID
		}
		var userTokenExpiration *string
		if seed.UserTokenExpiration != "" {
			userTokenExpiration = &seed.UserTokenExpiration
		}
		var id uuid.UUID
		err := db.Primary().QueryRow(context.Background(), `
			INSERT INTO organizations (name, slug, "rootOrgId", "parentOrgId", "shouldUseNewPrivilegeSystem", "userTokenExpiration")
			VALUES ($1, $1, $2, $2, $3, $4) RETURNING id`,
			seed.Name, rootOrgID, !seed.OnOldPrivilegeSystem, userTokenExpiration).Scan(&id)
		require.NoError(t, err)
		return id
	})
}
