package additionalprivilegetest

import (
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
	"testing"

	"github.com/infisical/api/internal/domain/platform/additionalprivilege/store"
)

type Fixtures interface {
	CreateProjects(t *testing.T) (org, otherOrg uuid.UUID, id, otherID string)
}

func RunStoreContract(t *testing.T, s store.Store, f Fixtures) {
	org, other, id, otherID := f.CreateProjects(t)
	got, err := s.FindProjectBySlug(t.Context(), org, "legacy")
	require.NoError(t, err)
	require.NotNil(t, got)
	require.Equal(t, id, got.ID)
	require.Equal(t, "Legacy", got.Name)
	require.NoError(t, got.AssertAllowsAdditionalPrivileges())
	require.False(t, got.UsesNewPrivilegeSystem())

	got, err = s.FindProjectBySlug(t.Context(), other, "legacy")
	require.NoError(t, err)
	require.NotNil(t, got)
	require.Equal(t, otherID, got.ID)
	require.Error(t, got.AssertAllowsAdditionalPrivileges())
	require.True(t, got.UsesNewPrivilegeSystem())

	for _, slug := range []string{"missing", "deleted", "Legacy"} {
		got, err := s.FindProjectBySlug(t.Context(), org, slug)
		require.NoError(t, err)
		require.Nil(t, got)
	}
}
