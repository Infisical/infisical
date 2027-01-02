//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	"github.com/infisical/api/internal/domain/platform/instanceconfig/store"
	instanceconfigtest "github.com/infisical/api/internal/domain/platform/instanceconfig/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// super_admin is one row for the whole database, so these tests start by removing it and must not
// run in parallel with each other.
func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	ctx := context.Background()
	_, err := db.Primary().Exec(ctx, `DELETE FROM super_admin`)
	require.NoError(t, err)
	s := store.NewPostgres(pgtx.PoolConn(db))
	instanceconfigtest.RunStoreContract(t, s)

	t.Run("joins the default auth org", func(t *testing.T) {
		orgID := pgtest.NewOrg(t, db)
		config, err := s.FindForUpdate(ctx)
		require.NoError(t, err)
		config.ChangeDefaultAuthOrg(&orgID)
		require.NoError(t, s.Save(ctx, config))
		t.Cleanup(func() {
			config.ChangeDefaultAuthOrg(nil)
			_ = s.Save(ctx, config)
		})

		saved, err := s.Find(ctx, pgtx.Primary)
		require.NoError(t, err)
		got := saved.Settings()
		require.Equal(t, orgID, *got.DefaultAuthOrgID)
		require.NotNil(t, got.DefaultAuthOrgSlug)
		require.Nil(t, got.DefaultAuthOrgAuthMethod)
		require.Equal(t, models.ID, got.ID)
	})
}
