package emaildomaintest

import (
	"context"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/emaildomain/models"
	"github.com/infisical/api/internal/domain/platform/emaildomain/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

func RunStoreContract(t *testing.T, st store.Store, tx pgtx.Runner[store.Store], root, child, other uuid.UUID) {
	t.Helper()
	ctx := t.Context()
	rows, err := st.ListByOrg(ctx, root, pgtx.Replica)
	require.NoError(t, err)
	require.Empty(t, rows)
	now := time.Now().UTC().Truncate(time.Millisecond)
	pending, err := models.NewDomain(root, "Example.com", now)
	require.NoError(t, err)
	created, err := st.Insert(ctx, pending)
	require.NoError(t, err)
	require.Equal(t, pending.Record(), created.Record())
	id := created.Record().ID
	row, err := st.Find(ctx, id, &other)
	require.NoError(t, err)
	require.Nil(t, row)
	_, err = st.Insert(ctx, models.NewAdminDomain(child, "child.example.com", now))
	require.NoError(t, err)
	_, err = st.Insert(ctx, models.NewAdminDomain(other, "other.example.com", now))
	require.NoError(t, err)
	rows, err = st.ListByRootOrgOf(ctx, child, pgtx.Replica)
	require.NoError(t, err)
	require.Len(t, rows, 1)
	require.Equal(t, id, rows[0].Record().ID)
	count, err := st.CountInOrgTree(ctx, child)
	require.NoError(t, err)
	require.Equal(t, 2, count)

	require.NoError(t, tx.Run(ctx, func(ctx context.Context, st store.Store, _ *pgtx.Tx) error {
		require.NoError(t, st.LockClaim(ctx))
		require.NoError(t, created.Confirm([]string{created.TXT()}, now))
		saved, err := st.Save(ctx, created)
		require.NoError(t, err)
		require.True(t, saved.IsVerified())
		return nil
	}))
	count, err = st.CountVerified(ctx, root, pgtx.Primary)
	require.NoError(t, err)
	require.Equal(t, 1, count)
	admin, total, err := st.ListAdmin(ctx, store.Query{Search: "example.COM", Limit: 1, Offset: 1})
	require.NoError(t, err)
	require.Equal(t, 3, total)
	require.Len(t, admin, 1)
	require.Equal(t, "example.com", admin[0].Domain.Name())
	require.Equal(t, "Root", *admin[0].OrgName)
	admin, total, err = st.ListAdmin(ctx, store.Query{Search: "%", Limit: 10})
	require.NoError(t, err)
	require.Zero(t, total)
	require.Empty(t, admin)
	require.NoError(t, st.Delete(ctx, id))
	row, err = st.Find(ctx, id, nil)
	require.NoError(t, err)
	require.Nil(t, row)
}
