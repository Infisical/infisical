package sessions_test

import (
	"encoding/base64"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

func TestPamSessionCredentials_Gateway(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should give the session's gateway the account's credentials and a fresh recording key and upload token", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)
		sessionID := startSession(t, tn.Admin.API, acct)

		// Action
		res, err := gw.API.GetPamSessionCredentialsWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, acct.Username, res.JSON200.Credentials["username"])
		require.Equal(t, acct.Password, res.JSON200.Credentials["password"])
		rec := res.JSON200.Recording
		require.NotNil(t, rec)
		require.Equal(t, "postgres", string(rec.StorageBackend))
		require.Equal(t, sessionID.String(), rec.SessionId)
		key, err := base64.StdEncoding.DecodeString(rec.SessionKey)
		require.NoError(t, err)
		require.Len(t, key, 32)
		require.NotEmpty(t, rec.UploadToken)
	})

	t.Run("should return the same recording key and no upload token when the gateway fetches again", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))
		first := fetchCredentials(t, gw, sessionID)

		// Action
		res, err := gw.API.GetPamSessionCredentialsWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, first.SessionKey, res.JSON200.Recording.SessionKey)
		require.Empty(t, res.JSON200.Recording.UploadToken)
	})

	t.Run("should refuse a user's token with 403 and mint no recording key", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))

		// Action
		res, err := tn.Admin.API.GetPamSessionCredentialsWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		requireNoRecording(t, tn, sessionID)
	})

	t.Run("should answer 404 and mint no recording key for another gateway of the same organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw, other := pam.NewConnectedGateway(t, tn), pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))

		// Action
		res, err := other.API.GetPamSessionCredentialsWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, "Session not found", apierr.Message(res.Body))
		requireNoRecording(t, tn, sessionID)
	})

	t.Run("should answer 404 and mint no recording key for another organization's gateway", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		gw, theirs := pam.NewConnectedGateway(t, tn), pam.NewConnectedGateway(t, other)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))

		// Action
		res, err := theirs.API.GetPamSessionCredentialsWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		requireNoRecording(t, tn, sessionID)
	})

	t.Run("should refuse with 400 once the session is terminated", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))
		terminate(t, tn.Admin.API, sessionID)

		// Action
		res, err := gw.API.GetPamSessionCredentialsWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Session is not active", apierr.Message(res.Body))
		requireNoRecording(t, tn, sessionID)
	})
}

// requireNoRecording checks that no gateway has claimed the session's recording key.
func requireNoRecording(t *testing.T, tn *harness.Tenant, sessionID uuid.UUID) {
	t.Helper()
	res, err := tn.Admin.API.PamSessionPlaybackWithResponse(t.Context(), sessionID)
	require.NoError(t, err)
	requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
	require.Equal(t, "No recording available for session "+sessionID.String(), apierr.Message(res.Body))
}
