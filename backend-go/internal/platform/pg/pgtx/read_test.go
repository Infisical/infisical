package pgtx_test

import (
	"context"
	"errors"
	"testing"

	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type row struct{ id string }

func TestFindOnReplicaThenPrimary_ReturnsReplicaHitWithoutPrimaryRead(t *testing.T) {
	var reads []pgtx.ReadFrom
	got, err := pgtx.FindOnReplicaThenPrimary(context.Background(), pgtx.Replica, func(_ context.Context, from pgtx.ReadFrom) (*row, error) {
		reads = append(reads, from)
		return &row{id: "a"}, nil
	})
	require.NoError(t, err)
	assert.Equal(t, "a", got.id)
	assert.Equal(t, []pgtx.ReadFrom{pgtx.Replica}, reads)
}

func TestFindOnReplicaThenPrimary_RetriesPrimaryOnReplicaMiss(t *testing.T) {
	var reads []pgtx.ReadFrom
	got, err := pgtx.FindOnReplicaThenPrimary(context.Background(), pgtx.Replica, func(_ context.Context, from pgtx.ReadFrom) (*row, error) {
		reads = append(reads, from)
		if from == pgtx.Primary {
			return &row{id: "fresh"}, nil
		}
		return nil, nil
	})
	require.NoError(t, err)
	assert.Equal(t, "fresh", got.id)
	assert.Equal(t, []pgtx.ReadFrom{pgtx.Replica, pgtx.Primary}, reads)
}

func TestFindOnReplicaThenPrimary_ReadsPrimaryOnceWhenAsked(t *testing.T) {
	reads := 0
	got, err := pgtx.FindOnReplicaThenPrimary(context.Background(), pgtx.Primary, func(context.Context, pgtx.ReadFrom) (*row, error) {
		reads++
		return nil, nil
	})
	require.NoError(t, err)
	assert.Nil(t, got)
	assert.Equal(t, 1, reads)
}

func TestFindOnReplicaThenPrimary_DoesNotRetryAfterError(t *testing.T) {
	reads := 0
	boom := errors.New("boom")
	_, err := pgtx.FindOnReplicaThenPrimary(context.Background(), pgtx.Replica, func(context.Context, pgtx.ReadFrom) (*row, error) {
		reads++
		return nil, boom
	})
	require.ErrorIs(t, err, boom)
	assert.Equal(t, 1, reads)
}

func TestConnLock_RefusedOutsideTransactionAndNoOpInMemory(t *testing.T) {
	ctx := context.Background()
	require.ErrorIs(t, pgtx.Conn{}.Lock(ctx, "k"), pgtx.ErrLockOutsideTx)
	require.ErrorIs(t, pgtx.Conn{}.LockID(ctx, 1), pgtx.ErrLockOutsideTx)
}
