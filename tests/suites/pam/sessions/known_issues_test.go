package sessions_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestPamSession_KnownIssues(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should leave no session behind when access is refused because the gateway has no relay", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, newRelaylessGateway(t, tn))

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path()})

		// Assert
		pam.RequireStatus(t, http.StatusBadRequest, res)
		require.Empty(t, listSessionIDs(t, tn.Admin.API, nil))
	})

	t.Run("should refuse with 400 naming the gateway when the organization has never connected one", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := newRelaylessGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw)

		// Action
		res := access(t, tn.Admin.API, map[string]any{"path": acct.Path()})

		// Assert
		pam.RequireStatus(t, http.StatusBadRequest, res)
		require.Contains(t, apierr.Message(res.Body), gw.Name)
	})

	t.Run("should answer 404 when another organization's admin reads a session", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, gw.Gateway))

		// Action
		res, err := other.Admin.API.GetPamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusNotFound, res)
	})

	t.Run("should answer 404 when another organization's admin terminates a session", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, gw.Gateway))

		// Action
		res, err := other.Admin.API.TerminatePamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusNotFound, res)
		require.Equal(t, "active", sessionStatus(t, tn, sessionID))
	})

	t.Run("should answer 404 when another organization's admin reads a chunk of a session's recording", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, gw.Gateway))
		rec := fetchCredentials(t, gw, sessionID)
		uploaded := recordChunk(t, gw.API, sessionID, newChunk(t, 0), withUploadToken(rec.UploadToken))
		pam.RequireStatus(t, http.StatusOK, uploaded)

		// Action
		res, err := other.Admin.API.PamSessionChunkCiphertextWithResponse(t.Context(), sessionID, 0)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusNotFound, res)
	})

	t.Run("should answer 404 when another organization's admin reads a session's recording", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, gw.Gateway))
		fetchCredentials(t, gw, sessionID)

		// Action
		res, err := other.Admin.API.PamSessionPlaybackWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		pam.RequireStatus(t, http.StatusNotFound, res)
	})
}
