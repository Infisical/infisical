package sessions_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/wait"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamSession_Expiry(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should end the session and refuse its gateway credentials once its deadline passes", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path(), "duration": "1s"})
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		sessionID := uuid.MustParse(res.JSON200.SessionId)

		// Assert
		wait.Until(t, "the session expiring", func() bool { return sessionStatus(t, tn, sessionID) == "ended" })
		require.NotNil(t, getSession(t, tn.Admin.API, sessionID).EndedAt)
		creds, err := gw.API.GetPamSessionCredentialsWithResponse(t.Context(), sessionID)
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, creds.StatusCode(), creds.Body)
		require.Equal(t, "Session is not active", apierr.Message(creds.Body))
	})
}
