package models_test

import (
	"testing"

	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/certificates/codesigning/models"
)

func TestResolvePermission(t *testing.T) {
	t.Run("each built-in role grants its actions", func(t *testing.T) {
		for role, allowed := range map[models.Role][]models.Action{
			models.RoleAdmin:    {models.ActionEdit, models.ActionManageStatus, models.ActionManageMembers, models.ActionSign},
			models.RoleOperator: {models.ActionRead, models.ActionSign, models.ActionRequestSign, models.ActionExportCertificate},
			models.RoleAuditor:  {models.ActionRead, models.ActionExportCertificate},
		} {
			perm, err := models.ResolvePermission(models.Access{SignerMember: true, Grants: []models.Grant{{Slug: string(role)}}})
			require.NoError(t, err)
			for _, action := range allowed {
				require.True(t, perm.Can(action), "%s should %s", role, action)
			}
		}
		perm, err := models.ResolvePermission(models.Access{SignerMember: true, Grants: []models.Grant{{Slug: "auditor"}}})
		require.NoError(t, err)
		require.False(t, perm.Can(models.ActionSign))
		require.False(t, perm.Can(models.ActionEdit))
	})

	t.Run("a project admin reads and manages members without a signer role", func(t *testing.T) {
		perm, err := models.ResolvePermission(models.Access{ProjectAdmin: true, ProjectMember: true})
		require.NoError(t, err)
		require.True(t, perm.Can(models.ActionRead))
		require.True(t, perm.Can(models.ActionManageMembers))
		require.False(t, perm.Can(models.ActionSign))
	})

	t.Run("a project admin's fallback adds to its signer role", func(t *testing.T) {
		perm, err := models.ResolvePermission(models.Access{
			ProjectAdmin: true, ProjectMember: true, SignerMember: true, Grants: []models.Grant{{Slug: "auditor"}},
		})
		require.NoError(t, err)
		require.True(t, perm.Can(models.ActionManageMembers))
		require.False(t, perm.Can(models.ActionSign))
	})

	t.Run("a delegated OAuth token holds nothing", func(t *testing.T) {
		perm, err := models.ResolvePermission(models.Access{Delegated: true, SignerMember: true, Grants: []models.Grant{{Slug: "admin"}}})
		require.NoError(t, err)
		require.False(t, perm.Can(models.ActionRead))
		require.Error(t, perm.Assert(models.ActionRead))
	})

	t.Run("a custom resource role is refused", func(t *testing.T) {
		_, err := models.ResolvePermission(models.Access{SignerMember: true, Grants: []models.Grant{{Custom: true}}})
		require.ErrorContains(t, err, "Custom resource-level roles are not supported yet")
	})

	t.Run("an unknown role slug is refused", func(t *testing.T) {
		_, err := models.ResolvePermission(models.Access{SignerMember: true, Grants: []models.Grant{{Slug: "owner"}}})
		require.ErrorContains(t, err, "Signer role 'owner' not found")
	})

	t.Run("an actor that is neither member nor project admin is refused", func(t *testing.T) {
		_, err := models.ResolvePermission(models.Access{ProjectMember: true})
		require.ErrorContains(t, err, "You are not a member of this pki-signer.")
		_, err = models.ResolvePermission(models.Access{ProjectAdmin: true})
		require.Error(t, err)
	})
}
