//go:build integration

package pgtx_test

import (
	"context"
	"errors"
	"testing"
	"time"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/pg/pgtest"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// counters is a minimal store over key_value_store, enough to observe commit, rollback and locks.
type counters struct{ conn pgtx.Conn }

func (c counters) put(ctx context.Context, key string) error {
	_, err := c.conn.Writer().Exec(ctx, `INSERT INTO key_value_store (key, "integerValue") VALUES ($1, 1)`, key)
	return err
}

func (c counters) exists(ctx context.Context, key string) bool {
	var n int
	_ = c.conn.Reader(pgtx.Primary).QueryRow(ctx, `SELECT count(*) FROM key_value_store WHERE key = $1`, key).Scan(&n)
	return n == 1
}

func TestRunner_CommitsRollsBackAndOrdersAfterCommit(t *testing.T) {
	ctx := context.Background()
	db := pgtest.New(t)
	runner := pgtx.NewRunner(db, func(c pgtx.Conn) counters { return counters{conn: c} })
	outside := counters{conn: pgtx.PoolConn(db)}

	var hooks []string
	err := runner.Run(ctx, func(ctx context.Context, st counters, tx *pgtx.Tx) error {
		tx.AfterCommit(func(ctx context.Context) {
			if outside.exists(ctx, "committed") {
				hooks = append(hooks, "saw-commit")
			}
		})
		require.NoError(t, st.put(ctx, "committed"))
		assert.False(t, outside.exists(ctx, "committed"), "the write is invisible before commit")
		return runner.Within(tx).Run(ctx, func(ctx context.Context, joined counters, _ *pgtx.Tx) error {
			assert.True(t, joined.exists(ctx, "committed"), "a joined run shares the connection")
			return joined.put(ctx, "joined")
		})
	})
	require.NoError(t, err)
	assert.Equal(t, []string{"saw-commit"}, hooks)
	assert.True(t, outside.exists(ctx, "joined"))

	boom := errors.New("boom")
	hooks = nil
	err = runner.Run(ctx, func(ctx context.Context, st counters, tx *pgtx.Tx) error {
		tx.AfterCommit(func(context.Context) { hooks = append(hooks, "must-not-run") })
		require.NoError(t, st.put(ctx, "rolled-back"))
		return boom
	})
	require.ErrorIs(t, err, boom)
	assert.Empty(t, hooks)
	assert.False(t, outside.exists(ctx, "rolled-back"))
}

func TestConnLock_HeldUntilTransactionEnds(t *testing.T) {
	ctx := context.Background()
	db := pgtest.New(t)
	runner := pgtx.NewRunner(db, func(c pgtx.Conn) pgtx.Conn { return c })

	require.ErrorIs(t, pgtx.PoolConn(db).Lock(ctx, "k"), pgtx.ErrLockOutsideTx)

	holding := make(chan struct{})
	release := make(chan struct{})
	firstDone := make(chan error, 1)
	go func() {
		firstDone <- runner.Run(ctx, func(ctx context.Context, conn pgtx.Conn, _ *pgtx.Tx) error {
			if err := conn.Lock(ctx, "resource"); err != nil {
				return err
			}
			close(holding)
			<-release
			return nil
		})
	}()
	<-holding

	secondGotLock := make(chan struct{})
	secondDone := make(chan error, 1)
	go func() {
		secondDone <- runner.Run(ctx, func(ctx context.Context, conn pgtx.Conn, _ *pgtx.Tx) error {
			if err := conn.Lock(ctx, "other-resource"); err != nil {
				return err
			}
			if err := conn.Lock(ctx, "resource"); err != nil {
				return err
			}
			close(secondGotLock)
			return nil
		})
	}()

	select {
	case <-secondGotLock:
		t.Fatal("second transaction took a lock the first still holds")
	case <-time.After(300 * time.Millisecond):
	}
	close(release)
	require.NoError(t, <-firstDone)
	require.NoError(t, <-secondDone)
}
