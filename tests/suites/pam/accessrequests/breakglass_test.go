package accessrequests_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

const emergency = "production outage, paging on-call"

var allowBreakGlass = withPolicies(map[string]any{"allow-break-glass": true})

func (g gated) setBreakGlass(t *testing.T, users ...*harness.Principal) {
	t.Helper()
	refs := make([]map[string]any, 0, len(users))
	for _, u := range users {
		refs = append(refs, map[string]any{"type": "user", "id": u.ID})
	}
	res := configure(t, g.tn.Admin, g.folder, map[string]any{
		"steps":           []map[string]any{{"approvers": userRefs(g.approver.ID)}},
		"breakGlassUsers": refs,
	})
	require.Equalf(t, http.StatusOK, res.StatusCode(), "configuring break-glass users: %s", apierr.Body(res.Body))
}

func TestPamAccessRequest_BreakGlass(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should approve a break-glass request at once and record the reason on the grant", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, allowBreakGlass, launchable())
		g.setBreakGlass(t, g.requester)

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "1h", "reason": emergency, "breakGlass": true})

		// Assert
		require.NotNilf(t, res.JSON200, "breaking glass returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, statusApproved, g.status(t, res.JSON200.Request.Id))
		gr := g.grantFor(t, res.JSON200.Request.Id)
		require.True(t, gr.IsBreakGlass)
		require.Equal(t, emergency, *gr.BypassReason)
		require.NotNil(t, g.access(t, g.requester).JSON200)
	})

	t.Run("should break glass on the requester's own pending request", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, allowBreakGlass)
		g.setBreakGlass(t, g.requester)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res, err := g.requester.API.BreakGlassPamAccessApprovalRequestWithResponse(t.Context(), requestID,
			api.BreakGlassPamAccessApprovalRequestJSONRequestBody{BypassReason: emergency})

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "breaking glass: %s", apierr.Body(res.Body))
		require.Equal(t, statusApproved, g.status(t, requestID))
		require.True(t, g.grantFor(t, requestID).IsBreakGlass)
	})

	t.Run("should forbid breaking glass on someone else's request and keep it pending", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, allowBreakGlass)
		other := newMember(t, tn, g.folder, "other", roleConnector)
		g.setBreakGlass(t, g.requester, other)
		requestID := g.request(t, g.requester, "1h")

		// Action
		res, err := other.API.BreakGlassPamAccessApprovalRequestWithResponse(t.Context(), requestID,
			api.BreakGlassPamAccessApprovalRequestJSONRequestBody{BypassReason: emergency})

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not permitted to bypass approval on this request", apierr.Message(res.Body))
		require.Equal(t, statusPending, g.status(t, requestID))
		require.Empty(t, g.grants(t))
	})

	t.Run("should forbid a requester who is not a break-glass user and create nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, allowBreakGlass)
		other := newMember(t, tn, g.folder, "other", roleConnector)
		g.setBreakGlass(t, other)

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "1h", "reason": emergency, "breakGlass": true})

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "You are not a break-glass user for this folder", apierr.Message(res.Body))
		require.Zero(t, requestCount(t, tn, g.folder))
	})

	t.Run("should forbid breaking glass when the template does not allow it", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn)
		g.setBreakGlass(t, g.requester)

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "1h", "reason": emergency, "breakGlass": true})

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "Break-glass is not enabled for '"+g.account.Name+"'. Ask a PAM admin to turn on the Allow Break-Glass policy on its template.", apierr.Message(res.Body))
		require.Zero(t, requestCount(t, tn, g.folder))
	})

	t.Run("should refuse breaking glass with a reason under ten characters", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, allowBreakGlass)
		g.setBreakGlass(t, g.requester)

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "1h", "reason": "urgent", "breakGlass": true})

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "A reason of at least 10 characters is required to break glass. It is recorded in the audit log.", apierr.Message(res.Body))
		require.Zero(t, requestCount(t, tn, g.folder))
	})
}
