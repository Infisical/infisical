package rotation_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestPamCredentialHealth_Check(t *testing.T) {
	t.Parallel()

	t.Run("should report and record healthy when the stored credential logs in", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOnline(t)
		acct := e.account(t)

		// Action
		res := checkHealth(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t, "healthy", res.JSON200.HeartbeatStatus)
		require.Nil(t, res.JSON200.Message)
		got := health(t, e.tn.Admin, acct.ID).JSON200.Heartbeat
		require.Equal(t, api.GetPamAccountCredentialHealth200JSONResponseBodyHeartbeatStatus("healthy"), *got.Status)
		require.NotNil(t, got.LastCheckedAt)
		require.Equal(t, *got.LastCheckedAt, *got.LastHealthyAt)
		require.NotNil(t, got.NextCheckAt)
		require.Nil(t, got.LastMessage)
	})

	t.Run("should report invalid credentials with the database's reason and stop scheduled checks when the password changed out of band", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOnline(t)
		acct := e.account(t)
		e.target.SetPassword(t, acct.Username, "changed_out_of_band")

		// Action
		res := checkHealth(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t, "invalid-credentials", res.JSON200.HeartbeatStatus)
		require.Contains(t, *res.JSON200.Message, `password authentication failed for user "`+acct.Username+`"`)
		got := health(t, e.tn.Admin, acct.ID).JSON200.Heartbeat
		require.Equal(t, api.GetPamAccountCredentialHealth200JSONResponseBodyHeartbeatStatus("invalid-credentials"), *got.Status)
		require.Equal(t, *res.JSON200.Message, *got.LastMessage)
		require.Nil(t, got.NextCheckAt)
		require.Equal(t, acct.Password, reveal(t, e.tn.Admin, acct.ID).Password)
	})

	t.Run("should report that it cannot check when the gateway is offline", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)

		// Action
		res := checkHealth(t, e.tn.Admin, acct.ID)

		// Assert
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t, "cannot-check", res.JSON200.HeartbeatStatus)
		require.Equal(t, "The gateway could not be reached", *res.JSON200.Message)
		got := health(t, e.tn.Admin, acct.ID).JSON200.Heartbeat
		require.Equal(t, api.GetPamAccountCredentialHealth200JSONResponseBodyHeartbeatStatus("cannot-check"), *got.Status)
		require.Nil(t, got.LastHealthyAt)
	})

	t.Run("should refuse and record nothing when the actor cannot view the credential", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		connector := newFolderMember(t, e.tn, e.folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)

		// Action
		res := checkHealth(t, connector, acct.ID)

		// Assert
		require.Equalf(t, http.StatusForbidden, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Nil(t, health(t, e.tn.Admin, acct.ID).JSON200.Heartbeat.LastCheckedAt)
	})
}

func TestPamCredentialHealth_Get(t *testing.T) {
	t.Parallel()

	t.Run("should report a daily schedule and no result when the account was never checked", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)

		// Action
		res := health(t, e.tn.Admin, acct.ID)

		// Assert
		got := res.JSON200.Heartbeat
		require.True(t, got.Enabled)
		require.EqualValues(t, 86400, *got.IntervalSeconds)
		require.Equal(t, e.tmpl.Name, got.TemplateName)
		require.Nil(t, got.Status)
		require.Nil(t, got.LastCheckedAt)
	})

	t.Run("should let a folder auditor read health", func(t *testing.T) {
		t.Parallel()

		// Setup
		e := setupOffline(t)
		acct := e.account(t)
		auditor := newFolderMember(t, e.tn, e.folder, api.AddPamFolderUserMemberJSONBodyRoleAuditor)

		// Action
		res, err := auditor.API.GetPamAccountCredentialHealthWithResponse(t.Context(), acct.ID)

		// Assert
		require.NoError(t, err)
		require.Equalf(t, http.StatusOK, res.StatusCode(), "%s", apierr.Body(res.Body))
		require.Equal(t, e.tmpl.Name, res.JSON200.Heartbeat.TemplateName)
	})
}
