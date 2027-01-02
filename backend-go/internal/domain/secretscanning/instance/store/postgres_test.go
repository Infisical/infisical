//go:build integration

package store_test

import (
	"context"
	"testing"

	"github.com/infisical/api/internal/domain/secretscanning/instance/store"
	instancetest "github.com/infisical/api/internal/domain/secretscanning/instance/testing"
	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func TestPostgresStore_Contract(t *testing.T) {
	db := pgtest.New(t)
	runner := pgtx.NewRunner(db, func(c pgtx.Conn) store.Store { return store.NewPostgres(c) })
	inTx := func(ctx context.Context, work func(context.Context, store.Store) error) error {
		return runner.Run(ctx, func(ctx context.Context, s store.Store, _ *pgtx.Tx) error { return work(ctx, s) })
	}
	instancetest.RunStoreContract(t, store.NewPostgres(pgtx.PoolConn(db)), inTx, func(t *testing.T) string { return pgtest.NewOrg(t, db) })
}
