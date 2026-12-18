package organization_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func TestOrganization_Reads(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list the user's org with their role, and the same org with no sub-orgs", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		member := tn.NewUser(t, harness.OrgRole("member"))

		// Action
		orgs, err := member.API.ListOrganizationsWithResponse(t.Context())
		require.NoError(t, err)
		accessible, err := member.API.ListAccessibleOrganizationsWithSubOrgsWithResponse(t.Context())
		require.NoError(t, err)

		// Assert
		requireStatus(t, http.StatusOK, orgs.StatusCode(), orgs.Body)
		require.Len(t, orgs.JSON200.Organizations, 1)
		require.Equal(t, tn.OrgID, orgs.JSON200.Organizations[0].Id)
		require.Equal(t, "member", orgs.JSON200.Organizations[0].UserRole)
		requireStatus(t, http.StatusOK, accessible.StatusCode(), accessible.Body)
		require.Len(t, accessible.JSON200.Organizations, 1)
		require.Equal(t, tn.OrgID, accessible.JSON200.Organizations[0].Id)
		require.Empty(t, accessible.JSON200.Organizations[0].SubOrganizations)
	})

	t.Run("should give the org a session lifetime even when it set none", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)

		// Action
		res, err := tn.Admin.API.GetOrganizationByIdWithResponse(t.Context(), tn.OrgID.String())

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, tn.OrgID, res.JSON200.Organization.Id)
		require.NotNil(t, res.JSON200.Organization.UserTokenExpiration)
		require.NotEmpty(t, *res.JSON200.Organization.UserTokenExpiration)
	})
}
