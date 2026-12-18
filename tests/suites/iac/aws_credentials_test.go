package iac_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture"
	fixturepam "github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func (proj *iacProject) hasAwsCredentials(t *testing.T) bool {
	t.Helper()
	res, err := proj.tn.Admin.API.GetIacAwsCredentialsWithResponse(t.Context(), proj.project.ID)
	require.NoError(t, err)
	require.NotNilf(t, res.JSON200, "reading the credentials returned %d: %s", res.StatusCode(), apierr.Body(res.Body))
	return res.JSON200.Credential != nil
}

// Saving with a role Infisical can assume, and the credentials a job then gets, are in
// suitesisolated/iac, which runs an instance holding an AWS credential of its own.
func TestIacAwsCredentials(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse a connection that uses an access key and save nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		conn := fixture.NewAppConnection(t, tn, fixture.AWSAccessKeyAppConnection)

		// Action
		res, err := tn.Admin.API.SaveIacAwsCredentialsWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{
				"appConnectionId": conn.ID, "planAppConnectionId": nil, "region": "us-east-1", "sessionDurationSeconds": 3600,
			}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusBadRequest, res.StatusCode())
		require.Contains(t, apierr.Message(res.Body), "uses an access key")
		require.False(t, proj.hasAwsCredentials(t), "credentials over a long-lived key were saved")
	})

	t.Run("should refuse a viewer saving credentials", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)
		conn := fixture.NewAppConnection(t, tn, fixture.AWSAccessKeyAppConnection)
		viewer := proj.project.NewUser(t, fixture.WithRoles(roleViewer))

		// Action
		res, err := viewer.API.SaveIacAwsCredentialsWithBodyWithResponse(t.Context(), proj.project.ID, "application/json",
			fixturepam.JSONBody(t, map[string]any{
				"appConnectionId": conn.ID, "planAppConnectionId": nil, "region": "us-east-1", "sessionDurationSeconds": 3600,
			}))

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusForbidden, res.StatusCode())
		require.False(t, proj.hasAwsCredentials(t), "a viewer's credentials were saved")
	})

	t.Run("should answer not found removing credentials a stack does not have", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		proj := newIacProject(t, tn)

		// Action
		res, err := tn.Admin.API.DeleteIacStackAwsCredentialsWithResponse(t.Context(), proj.project.ID, proj.stackID)

		// Assert
		require.NoError(t, err)
		require.Equal(t, http.StatusNotFound, res.StatusCode())
	})
}
