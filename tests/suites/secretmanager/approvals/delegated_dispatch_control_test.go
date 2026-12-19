package approvals_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fakes/servicenow"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/infra/fakenet"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

func TestDelegatedAccessRequest_RetryDispatch(t *testing.T) {
	t.Parallel()

	t.Run("should send a request ServiceNow refused again and wait for its decision when the requester retries", func(t *testing.T) {
		t.Parallel()

		// Setup
		req := newFailedDispatchRequest(t)

		// Action
		res, err := req.requester.API.RetryAccessApprovalRequestDelegatedDispatchWithResponse(t.Context(), req.id)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "retrying: %s", apierr.Body(res.Body))
		req.sn.ExpectEvent[servicenow.AccessRequestCreated](t, func(e servicenow.AccessRequestCreated) bool {
			return e.RequestID == req.id.String()
		}, fakenet.Within(outboxWait))
		require.Equal(t, delegatedState{status: "pending", delegated: "waiting_approval"}, req.await(t, "pending", "waiting_approval"))
	})

	t.Run("should refuse to resend a request ServiceNow already holds", func(t *testing.T) {
		t.Parallel()

		// Setup
		req := newWaitingDelegatedRequest(t)

		// Action
		res, err := req.requester.API.RetryAccessApprovalRequestDelegatedDispatchWithResponse(t.Context(), req.id)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Only requests that failed to reach ServiceNow can be sent again", apierr.Message(res.Body))
		req.sn.ExpectNoEvent[servicenow.AccessRequestCreated](t, nil, fakenet.Within(quietWait))
		require.Equal(t, delegatedState{status: "pending", delegated: "waiting_approval"}, req.current(t))
	})

	t.Run("should refuse a member who cannot read approval requests retrying another user's request", func(t *testing.T) {
		t.Parallel()

		// Setup
		req := newFailedDispatchRequest(t)
		other := req.proj.NewUser(t, fixture.WithPrincipalName("other"), fixture.WithRoles("no-access"))
		before := req.current(t)

		// Action
		res, err := other.API.RetryAccessApprovalRequestDelegatedDispatchWithResponse(t.Context(), req.id)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "retrying: %s", apierr.Body(res.Body))
		req.sn.ExpectNoEvent[servicenow.AccessRequestCreated](t, nil, fakenet.Within(quietWait))
		require.Equal(t, before, req.current(t))
	})
}

func TestDelegatedAccessRequest_CancelDispatch(t *testing.T) {
	t.Parallel()

	t.Run("should cancel a request ServiceNow holds and free the policy for editing when the requester cancels", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, "The legacy access request list reports every cancelled request as rejected.")

		// Setup
		req := newWaitingDelegatedRequest(t)
		require.Equal(t, http.StatusConflict, req.renamePolicy(t))

		// Action
		res, err := req.requester.API.CancelAccessApprovalRequestWithResponse(t.Context(), req.id)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "cancelling: %s", apierr.Body(res.Body))
		require.Equal(t, delegatedState{
			status:    "rejected",
			delegated: "failed",
			reason:    "This request was cancelled in Infisical, so a decision made in ServiceNow no longer applies.",
		}, req.current(t))
		require.Equal(t, http.StatusForbidden, req.callback(t, req.record.CallbackToken))
		require.Equal(t, http.StatusOK, req.renamePolicy(t))
		require.Equal(t, "renamed", accessPolicyName(t, req.proj, req.policyID))
	})

	t.Run("should refuse cancelling a request twice", func(t *testing.T) {
		t.Parallel()

		// Setup
		req := newWaitingDelegatedRequest(t)
		first, err := req.requester.API.CancelAccessApprovalRequestWithResponse(t.Context(), req.id)
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, first.StatusCode(), "cancelling: %s", apierr.Body(first.Body))

		// Action
		res, err := req.requester.API.CancelAccessApprovalRequestWithResponse(t.Context(), req.id)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Only pending requests can be cancelled", apierr.Message(res.Body))
		require.Equal(t, "failed", req.current(t).delegated)
	})

	t.Run("should refuse a member who cannot edit approval policies cancelling another user's request and keep it pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		req := newWaitingDelegatedRequest(t)
		other := req.proj.NewUser(t, fixture.WithPrincipalName("other"), fixture.WithRoles("no-access"))

		// Action
		res, err := other.API.CancelAccessApprovalRequestWithResponse(t.Context(), req.id)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "cancelling: %s", apierr.Body(res.Body))
		require.Equal(t, delegatedState{status: "pending", delegated: "waiting_approval"}, req.current(t))
		require.Equal(t, http.StatusConflict, req.renamePolicy(t))
	})
}

// newFailedDispatchRequest is a request ServiceNow refused with a 401, which no retry of
// the same event can fix, so it waits in failed_dispatch for someone to resend it.
func newFailedDispatchRequest(t *testing.T) *delegatedRequest {
	t.Helper()
	req := newDelegatedPolicy(t)
	req.sn.Fail(t, http.MethodPost, "/api/x_infis_approvals/v1/infisical/access_request", http.StatusUnauthorized, fakenet.Times(1))
	req.id = requestAccess(t, req.requester, req.proj, "dev", "/")
	failed := req.await(t, "pending", "failed_dispatch")
	require.NotEmpty(t, failed.reason)
	return req
}
