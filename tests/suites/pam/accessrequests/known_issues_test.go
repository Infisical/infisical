package accessrequests_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamAccessRequest_KnownIssues(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should say an account under a policy needs approval when the check names only the account", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())
		mustCreatePolicy(t, tn.Admin, policyBody(g.folder, "policy-"+id.Short(), "2h", []uuid.UUID{g.approver.ID}))
		project, err := g.requester.API.GetPamProjectWithResponse(t.Context())
		require.NoError(t, err)
		require.NotNilf(t, project.JSON200, "reading the PAM project returned %d: %s", project.StatusCode(), apierr.Body(project.Body))

		// Action
		res, err := g.requester.API.CheckPamAccessPolicyMatchWithBodyWithResponse(t.Context(), "application/json", pam.JSONBody(t, map[string]any{
			"projectId": project.JSON200.ProjectId, "inputs": map[string]any{"accountId": g.account.ID},
		}))

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "checking the policy match returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.True(t, res.JSON200.RequiresApproval)
	})
}
