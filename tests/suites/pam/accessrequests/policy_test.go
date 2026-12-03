package accessrequests_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamAccessApprovalPolicy_Lifecycle(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list and read back a policy created on the folder", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())
		name := "policy-" + id.Short()

		// Action
		policyID := mustCreatePolicy(t, tn.Admin, policyBody(g.folder, name, "2h", []uuid.UUID{g.approver.ID}))

		// Assert
		require.Equal(t, []uuid.UUID{policyID}, listPolicies(t, tn, g.folder))
		res, err := tn.Admin.API.GetPamAccessApprovalPolicyWithResponse(t.Context(), policyID)
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "reading the policy returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, name, res.JSON200.Policy.Name)
		require.Equal(t, "2h", res.JSON200.Policy.Constraints.Constraints.AccessDuration.Max)
	})

	t.Run("should refuse a second policy on the same folder and keep only the first", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())
		first := "first-" + id.Short()
		firstID := mustCreatePolicy(t, tn.Admin, policyBody(g.folder, first, "2h", []uuid.UUID{g.approver.ID}))

		// Action
		res := createPolicy(t, tn.Admin, policyBody(g.folder, "second-"+id.Short(), "2h", []uuid.UUID{g.approver.ID}))

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "An approval policy named '"+first+"' already governs this scope. Update it instead of creating another.", apierr.Message(res.Body))
		require.Equal(t, []uuid.UUID{firstID}, listPolicies(t, tn, g.folder))
	})

	t.Run("should forbid a folder member who cannot manage policies from creating one", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())

		// Action
		res := createPolicy(t, g.requester, policyBody(g.folder, "policy-"+id.Short(), "2h", []uuid.UUID{g.requester.ID}))

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not authorized to manage this folder's approval configuration", apierr.Message(res.Body))
		require.Empty(t, listPolicies(t, tn, g.folder))
	})

	t.Run("should make the updated approver the one who can approve", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())
		policyID := mustCreatePolicy(t, tn.Admin, policyBody(g.folder, "policy-"+id.Short(), "2h", []uuid.UUID{g.approver.ID}))
		replacement := newMember(t, tn, g.folder, "replacement", roleAdmin)

		// Action
		res, err := tn.Admin.API.UpdatePamAccessApprovalPolicyWithBodyWithResponse(t.Context(), policyID, "application/json",
			pam.JSONBody(t, map[string]any{"steps": []map[string]any{{"requiredApprovals": 1, "approvers": userRefs(replacement.ID)}}}))

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "updating the policy: %s", apierr.Body(res.Body))
		requestID := g.request(t, g.requester, "1h")
		refused := approve(t, g.approver, requestID)
		require.Equal(t, http.StatusForbidden, refused.StatusCode())
		mustApprove(t, replacement, requestID)
		require.Equal(t, statusApproved, g.status(t, requestID))
	})

	t.Run("should refuse new requests once the folder's policy is deleted", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())
		policyID := mustCreatePolicy(t, tn.Admin, policyBody(g.folder, "policy-"+id.Short(), "2h", []uuid.UUID{g.approver.ID}))

		// Action
		res, err := tn.Admin.API.DeletePamAccessApprovalPolicyWithResponse(t.Context(), policyID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "deleting the policy: %s", apierr.Body(res.Body))
		require.Empty(t, listPolicies(t, tn, g.folder))
		refused := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "1h"})
		require.Equal(t, http.StatusForbidden, refused.StatusCode())
		require.Equal(t, "No approval configuration found for this folder", apierr.Message(refused.Body))
	})
}
