package iac_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// executorGateway reads which gateway the project's runs execute on.
func (proj *iacProject) executorGateway(t *testing.T) *string {
	t.Helper()
	res, err := proj.tn.Admin.API.GetIacSettingsWithResponse(t.Context(), proj.project.ID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the settings returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Settings.GatewayId
}

func TestIacGatewayUsage(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list the project among its gateway's connected resources", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		gatewayID := uuid.MustParse(*proj.executorGateway(t))

		// Action
		res, err := tn.Admin.API.GetGatewayConnectedResourcesWithResponse(t.Context(), gatewayID)

		// Assert
		require.NoError(t, err)
		require.NotNilf(t, res.JSON200, "listing connected resources returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
		require.Len(t, res.JSON200.IacProjects, 1)
		require.Equal(t, proj.project.ID, res.JSON200.IacProjects[0].Id)
		require.Equal(t, proj.project.Name, res.JSON200.IacProjects[0].Name)
	})

	t.Run("should refuse to delete a gateway a project runs on and keep the project's executor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		gatewayID := *proj.executorGateway(t)

		// Action
		res, err := tn.Admin.API.DeleteGatewayWithResponse(t.Context(), gatewayID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusBadRequest, res.StatusCode(), "deleting the gateway: %s", apierr.Body(res.Body))
		require.Contains(t, string(res.Body), proj.project.Name)
		require.Equal(t, &gatewayID, proj.executorGateway(t))
	})
}
