package templates_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func pamProjectID(t *testing.T, p *harness.Principal) string {
	t.Helper()
	res, err := p.API.GetPamProjectWithResponse(t.Context())
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	return res.JSON200.ProjectId
}

func TestPamProject_Get(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should resolve one project per organization whoever asks", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		member := pamMember(t, tn, api.AddPamProductIdentityMemberJSONBodyRoleMember)

		// Action
		first := pamProjectID(t, tn.Admin)

		// Assert
		require.NotEmpty(t, first)
		require.Equal(t, first, pamProjectID(t, tn.Admin))
		require.Equal(t, first, pamProjectID(t, member))
		require.NotEqual(t, first, pamProjectID(t, other.Admin))
	})
}

func TestPamAccountTypes_List(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should offer each type only the policies that apply to it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		member := pamMember(t, tn, api.AddPamProductIdentityMemberJSONBodyRoleMember)

		// Action
		res, err := member.API.ListPamAccountTypesWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		policies := map[string][]string{}
		for _, at := range res.JSON200.AccountTypes {
			for _, p := range at.ApplicablePolicies {
				policies[string(at.Type)] = append(policies[string(at.Type)], string(p.Key))
			}
		}
		require.Contains(t, policies["postgres"], "output-masking")
		require.NotContains(t, policies["postgres"], "command-blocking")
		require.Contains(t, policies["ssh"], "command-blocking")
		require.Contains(t, policies["ssh"], "require-reason")
	})
}

func TestPamResourceRoles_List(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list the four built-in resource roles", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		member := pamMember(t, tn, api.AddPamProductIdentityMemberJSONBodyRoleMember)

		// Action
		res, err := member.API.ListPamResourceRolesWithResponse(t.Context())

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusOK, res)
		slugs := []string{}
		for _, r := range res.JSON200.Roles {
			require.True(t, r.IsDefault)
			slugs = append(slugs, r.Slug)
		}
		require.Equal(t, []string{"admin", "operator", "connector", "auditor"}, slugs)
	})
}
