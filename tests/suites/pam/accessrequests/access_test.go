package accessrequests_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamAccessRequest_GatesAccess(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a session on a gated account while the request is pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		g.request(t, g.requester, "1h")

		// Action
		res := g.access(t, g.requester)

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "access: %s", apierr.Body(res.Body))
		require.Equal(t, approvalRequired, apierr.Message(res.Body))
		require.Empty(t, g.grants(t))
	})

	t.Run("should allow a session once the request is approved", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, launchable())
		g.requireRefused(t, g.requester)
		mustApprove(t, g.approver, g.request(t, g.requester, "1h"))

		// Action
		res := g.access(t, g.requester)

		// Assert
		require.NotNilf(t, res.JSON200, "access returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.NotEmpty(t, res.JSON200.SessionId)
		require.Equal(t, g.gw.ID.String(), *res.JSON200.GatewayId)
	})

	t.Run("should keep refusing the requester and record no grant when the request is rejected", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res, err := g.approver.API.RejectPamAccessApprovalRequestWithResponse(t.Context(), requestID, api.RejectPamAccessApprovalRequestJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "rejecting: %s", apierr.Body(res.Body))
		require.Equal(t, statusRejected, g.status(t, requestID))
		require.Empty(t, g.grants(t))
		g.requireRefused(t, g.requester)
	})

	t.Run("should keep refusing the requester and record no grant when the request is cancelled", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res, err := g.requester.API.CancelPamAccessApprovalRequestWithResponse(t.Context(), requestID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "cancelling: %s", apierr.Body(res.Body))
		require.Equal(t, statusCancelled, g.status(t, requestID))
		require.Empty(t, g.grants(t))
		g.requireRefused(t, g.requester)
	})

	t.Run("should end the live session and refuse a new one once the grant is revoked", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, launchable())
		requestID := g.request(t, g.requester, "1h")
		mustApprove(t, g.approver, requestID)
		granted := g.access(t, g.requester)
		require.NotNilf(t, granted.JSON200, "access before revoking returned %d: %s", granted.StatusCode(), apierr.Body(granted.Body))
		grantID := g.grantFor(t, requestID).ID
		sessionID, err := uuid.Parse(granted.JSON200.SessionId)
		require.NoError(t, err)

		// Action
		res, err := g.approver.API.RevokePamAccessApprovalGrantWithResponse(t.Context(), grantID,
			api.RevokePamAccessApprovalGrantJSONRequestBody{RevocationReason: new("access no longer needed")})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		got, err := tn.Admin.API.GetPamAccessApprovalGrantWithResponse(t.Context(), grantID)
		require.NoError(t, err)
		require.NotNilf(t, got.JSON200, "reading the grant returned %d: %s", got.StatusCode(), apierr.Body(got.Body))
		require.Equal(t, "revoked", got.JSON200.Grant.Status)
		require.Equal(t, "access no longer needed", *got.JSON200.Grant.RevocationReason)
		session, err := tn.Admin.API.GetPamSessionWithResponse(t.Context(), sessionID)
		require.NoError(t, err)
		require.NotNilf(t, session.JSON200, "reading the session returned %d: %s", session.StatusCode(), apierr.Body(session.Body))
		require.Equal(t, "terminated", session.JSON200.Session.Status)
		g.requireRefused(t, g.requester)
	})

	t.Run("should refuse revoking a grant twice and keep it revoked", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")
		mustApprove(t, g.approver, requestID)
		grantID := g.grantFor(t, requestID).ID
		first, err := g.approver.API.RevokePamAccessApprovalGrantWithResponse(t.Context(), grantID,
			api.RevokePamAccessApprovalGrantJSONRequestBody{RevocationReason: new("access no longer needed")})
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, first.StatusCode(), "revoking: %s", apierr.Body(first.Body))

		// Action
		res, err := g.approver.API.RevokePamAccessApprovalGrantWithResponse(t.Context(), grantID,
			api.RevokePamAccessApprovalGrantJSONRequestBody{RevocationReason: new("second try")})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Grant is not active", apierr.Message(res.Body))
		got, err := tn.Admin.API.GetPamAccessApprovalGrantWithResponse(t.Context(), grantID)
		require.NoError(t, err)
		require.NotNilf(t, got.JSON200, "reading the grant returned %d: %s", got.StatusCode(), apierr.Body(got.Body))
		require.Equal(t, "revoked", got.JSON200.Grant.Status)
		require.Equal(t, "access no longer needed", *got.JSON200.Grant.RevocationReason)
	})

	t.Run("should forbid the requester from revoking their own grant and keep it active", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		requestID := g.request(t, g.requester, "1h")
		mustApprove(t, g.approver, requestID)
		grantID := g.grantFor(t, requestID).ID

		// Action
		res, err := g.requester.API.RevokePamAccessApprovalGrantWithResponse(t.Context(), grantID, api.RevokePamAccessApprovalGrantJSONRequestBody{})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "revoking: %s", apierr.Body(res.Body))
		require.Equal(t, "active", g.grantFor(t, requestID).Status)
	})
}
