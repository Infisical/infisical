package models_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/useraccount/models"
)

func TestAssessAccountDeletion(t *testing.T) {
	deleted := models.DeletionOrg{ID: "root-1", Name: "Solo"}

	t.Run("orgs deleted with the account and their sub-orgs need no other admin", func(t *testing.T) {
		d := models.AssessAccountDeletion(false, []models.DeletionOrg{deleted}, []models.AdminOrg{
			{ID: "root-1", Name: "Solo"},
			{ID: "sub-1", Name: "Solo Sub", RootOrgID: "root-1"},
			{ID: "root-2", Name: "Shared"},
		})
		require.False(t, d.CanDelete())
		require.Equal(t, []models.DeletionOrg{deleted}, d.LastMemberOrgs())
		require.Equal(t, []models.DeletionOrg{{ID: "root-2", Name: "Shared"}}, d.LastAdminOrgs())
	})

	t.Run("the only server admin cannot delete", func(t *testing.T) {
		d := models.AssessAccountDeletion(true, nil, nil)
		require.False(t, d.CanDelete())
		require.True(t, d.IsOnlyServerAdmin())
		require.Empty(t, d.LastAdminOrgs())
	})

	t.Run("last member orgs alone do not block", func(t *testing.T) {
		d := models.AssessAccountDeletion(false, []models.DeletionOrg{deleted}, nil)
		require.True(t, d.CanDelete())
	})
}
