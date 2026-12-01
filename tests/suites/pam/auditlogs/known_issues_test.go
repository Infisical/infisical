package auditlogs_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/stretchr/testify/require"
)

func TestPamAuditLog_KnownIssues(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should record a CLI session's start when its gateway first fetches the credentials", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)
		launched, err := tn.Admin.API.PamAccountAccessWithResponse(t.Context(), api.PamAccountAccessJSONRequestBody{Path: acct.Path()})
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, launched.StatusCode(), launched.Body)

		// Action
		fetched, err := gw.API.GetPamSessionCredentialsWithResponse(t.Context(), mustUUID(t, launched.JSON200.SessionId))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, fetched.StatusCode(), fetched.Body)
		e := event(t, tn, "pam-session-start", "sessionId", launched.JSON200.SessionId)
		require.Equal(t, "gateway", e.ActorType)
		require.Equal(t, acct.ID.String(), e.Metadata["accountId"])
	})
}
