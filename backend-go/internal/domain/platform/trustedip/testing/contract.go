package trustediptest

import (
	"testing"

	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/trustedip/models"
	"github.com/infisical/api/internal/domain/platform/trustedip/store"
)

func RunStoreContract(t *testing.T, st store.Store, project, other string) {
	t.Helper()
	ctx := t.Context()
	initial, err := st.List(ctx, project)
	require.NoError(t, err)
	require.Empty(t, initial)

	addr, err := models.ParseAddress("192.0.2.15/24")
	require.NoError(t, err)
	row, err := st.Create(ctx, project, addr, "initial", false)
	require.NoError(t, err)
	require.NotEqual(t, uuid.Nil, row.ID)
	require.Equal(t, addr, row.Address)
	require.Equal(t, project, row.ProjectID)
	require.False(t, *row.Active)
	require.NotZero(t, row.CreatedAt)
	id := row.ID.String()

	next, err := models.ParseAddress("2001:DB8::1")
	require.NoError(t, err)
	missing, err := st.Update(ctx, other, id, next, "wrong project")
	require.NoError(t, err)
	require.Nil(t, missing)
	missing, err = st.Delete(ctx, other, id)
	require.NoError(t, err)
	require.Nil(t, missing)
	rows, err := st.List(ctx, project)
	require.NoError(t, err)
	require.Equal(t, []models.Entry{*row}, rows)
	n, err := st.Count(ctx, project)
	require.NoError(t, err)
	require.Equal(t, 1, n)

	updated, err := st.Update(ctx, project, id, next, "")
	require.NoError(t, err)
	require.Equal(t, next, updated.Address)
	require.Equal(t, "", *updated.Comment)
	require.False(t, *updated.Active)
	require.Equal(t, row.CreatedAt, updated.CreatedAt)
	require.False(t, updated.UpdatedAt.Before(row.UpdatedAt))

	deleted, err := st.Delete(ctx, project, id)
	require.NoError(t, err)
	require.Equal(t, updated, deleted)
	deleted, err = st.Delete(ctx, project, id)
	require.NoError(t, err)
	require.Nil(t, deleted)
	n, err = st.Count(ctx, project)
	require.NoError(t, err)
	require.Zero(t, n)
}
