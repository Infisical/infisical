package rotation_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

func TestPamRotation_KnownIssues(t *testing.T) {
	t.Parallel()

	t.Run("should say the gateway could not be reached when a rotation runs on an offline gateway", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `getPlatformConnectionDetailsByGatewayId throws "Gateway Config for org <orgId>
			not found." for a gateway that never connected, and rotateNow passes it through, so the
			caller reads an internal lookup with an organization ID instead of the reason the
			credential health check gives for the same gateway.`)

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		mustSetRotationAccount(t, e.tn.Admin, acct.ID, acct.ID)

		// Action
		res := rotate(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Equal(t, "Rotation failed: The gateway could not be reached", apierr.Message(res.Body))
	})
}
