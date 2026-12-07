package accessrequests_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestPamAccessRequest_ApprovalGating(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should hold a request pending once the folder has an approver", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())
		setApprovers(t, tn, g.folder, g.approver.ID)

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "1h", "reason": "investigating an incident"})

		// Assert
		require.NotNilf(t, res.JSON200, "requesting access returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Equal(t, statusPending, g.status(t, res.JSON200.Request.Id))
	})

	t.Run("should refuse a request when the folder has no approval configuration", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		g := newGated(t, tn, withoutApprovalConfiguration())

		// Action
		res := createRequest(t, g.requester, map[string]any{"accountId": g.account.ID, "duration": "1h"})

		// Assert
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.Equal(t, "No approval configuration found for this folder", apierr.Message(res.Body))
		require.Zero(t, requestCount(t, tn, g.folder))
	})
}
