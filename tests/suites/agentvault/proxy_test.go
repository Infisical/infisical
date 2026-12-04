package agentvault_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/stretchr/testify/require"
)

func requireStatus(t *testing.T, want, got int, body []byte) {
	t.Helper()
	require.Equalf(t, want, got, "body: %s", apierr.Body(body))
}

// heartbeatStatus is the status a proxy token gets on the route a running proxy calls
// on every poll, so it shows whether Infisical still honours the token.
func heartbeatStatus(t *testing.T, tn *harness.Tenant, token string) int {
	t.Helper()
	res, err := tn.Client(t, token).AgentVaultProxyHeartbeatWithResponse(t.Context())
	require.NoError(t, err)
	return res.StatusCode()
}

func TestAgentVaultProxy_Revoke(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse the proxy's token after its access is revoked, and honour a rotated one", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
		created, err := tn.Admin.API.CreateAgentVaultProxyWithResponse(t.Context(), api.CreateAgentVaultProxyJSONRequestBody{
			ProjectId: new(project.ID),
			Name:      "proxy-" + id.Short(),
		})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, created.StatusCode(), created.Body)
		proxyID := created.JSON200.Proxy.Id
		oldToken := created.JSON200.ProxyToken
		require.Equal(t, http.StatusOK, heartbeatStatus(t, tn, oldToken))

		// Action
		revoked, err := tn.Admin.API.RevokeAgentVaultProxyAccessWithResponse(t.Context(), proxyID)
		require.NoError(t, err)

		// Assert
		requireStatus(t, http.StatusOK, revoked.StatusCode(), revoked.Body)
		require.Equal(t, http.StatusUnauthorized, heartbeatStatus(t, tn, oldToken))

		rotated, err := tn.Admin.API.RotateAgentVaultProxyTokenWithResponse(t.Context(), proxyID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, rotated.StatusCode(), rotated.Body)
		require.Equal(t, http.StatusOK, heartbeatStatus(t, tn, rotated.JSON200.ProxyToken))
		require.Equal(t, http.StatusUnauthorized, heartbeatStatus(t, tn, oldToken))
	})
}
