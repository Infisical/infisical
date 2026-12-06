package agentvault_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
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

// newProxy creates an Agent Vault proxy in a fresh agent-vault project and returns its id
// and the token it was issued.
func newProxy(t *testing.T, tn *harness.Tenant) (uuid.UUID, string) {
	t.Helper()
	project := fixture.NewProject(t, tn, fixture.WithProjectType("agent-vault"))
	created, err := tn.Admin.API.CreateAgentVaultProxyWithResponse(t.Context(), api.CreateAgentVaultProxyJSONRequestBody{
		ProjectId: new(project.ID),
		Name:      "proxy-" + id.Short(),
	})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, created.StatusCode(), created.Body)
	require.Equal(t, http.StatusOK, heartbeatStatus(t, tn, created.JSON200.ProxyToken))
	return created.JSON200.Proxy.Id, created.JSON200.ProxyToken
}

func TestAgentVaultProxy_Revoke(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse the proxy's token after its access is revoked", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proxyID, token := newProxy(t, tn)

		// Action
		res, err := tn.Admin.API.RevokeAgentVaultProxyAccessWithResponse(t.Context(), proxyID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, http.StatusUnauthorized, heartbeatStatus(t, tn, token))
	})
}

func TestAgentVaultProxy_RotateToken(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should honour the rotated token and keep refusing the revoked one when a revoked proxy is rotated", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proxyID, oldToken := newProxy(t, tn)
		revoked, err := tn.Admin.API.RevokeAgentVaultProxyAccessWithResponse(t.Context(), proxyID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, revoked.StatusCode(), revoked.Body)

		// Action
		res, err := tn.Admin.API.RotateAgentVaultProxyTokenWithResponse(t.Context(), proxyID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, http.StatusOK, heartbeatStatus(t, tn, res.JSON200.ProxyToken))
		require.Equal(t, http.StatusUnauthorized, heartbeatStatus(t, tn, oldToken))
	})
}
