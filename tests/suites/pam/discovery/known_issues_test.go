package discovery_test

import (
	"testing"

	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/spec"
	"github.com/stretchr/testify/require"
)

func TestPamDiscovery_KnownIssues(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should say the gateway could not be reached when the organization has never connected a gateway", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `getPlatformConnectionDetailsByGatewayId throws "Gateway Config for org <orgId>
			not found." for an org that never connected a gateway, and the run records it as is: an
			internal lookup naming the org id. The credential health check reports the same gateway
			as "The gateway could not be reached".`)

		// Setup
		e := newEnv(t, h, false)
		src := e.newSource(t)

		// Action
		got := e.scan(t, src.ID)

		// Assert
		require.Equal(t, "failed", got.Status)
		require.NotNil(t, got.ErrorMessage)
		require.Equal(t, "The gateway could not be reached", *got.ErrorMessage)
	})

	t.Run("should record an authentication failure for the instance when the credential account's password is wrong", func(t *testing.T) {
		t.Parallel()
		spec.Why(t, `The gateway tunnel (withProxy) rethrows the pg error as a BadRequestError with only its
			message, so describeConnectionError never sees SQLSTATE 28P01 and records the catch-all
			"Could not enumerate roles on this instance".`)

		// Setup
		e := newEnv(t, h, true)
		src := e.newSource(t)
		e.target.SetPassword(t, e.cred.Username, "not-the-stored-password")

		// Action
		got := e.scan(t, src.ID)

		// Assert
		require.Equal(t, []machineError{{Machine: e.machine(), Error: "Authentication failed for the credential account"}}, got.machineErrors(t))
	})
}
