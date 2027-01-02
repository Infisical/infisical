//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/auditlog/store"
	auditlogtest "github.com/infisical/api/internal/domain/platform/auditlog/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// DeleteExpired sets a transaction-local statement timeout, so the contract runs inside one.
func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	runner := pgtx.NewRunner(db, func(c pgtx.Conn) store.Store { return store.NewPostgres(c) })
	err := runner.Run(t.Context(), func(_ context.Context, s store.Store, _ *pgtx.Tx) error {
		auditlogtest.RunStoreContract(t, s)
		return nil
	})
	require.NoError(t, err)
}
