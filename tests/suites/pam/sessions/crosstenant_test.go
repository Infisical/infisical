package sessions_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

// The intended answer is 404 (pinned in TestPamSession_KnownIssues); today it is 403, so either counts as refused here.
func requireCrossTenantRefusal(t *testing.T, status int, body []byte) {
	t.Helper()
	require.Containsf(t, []int{http.StatusForbidden, http.StatusNotFound}, status, "body: %s", apierr.Body(body))
}

// requireNoSessionData requires a refusal body to name nothing of the session it refused.
func requireNoSessionData(t *testing.T, body []byte, acct pam.Account) {
	t.Helper()
	require.NotContains(t, string(body), acct.Name)
	require.NotContains(t, string(body), acct.Folder.Name)
	require.NotContains(t, string(body), acct.Username)
}

func TestPamSession_CrossTenant(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should refuse another organization's admin a session's details", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw.Gateway)
		sessionID := startSession(t, tn.Admin.API, acct)

		// Action
		res, err := other.Admin.API.GetPamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		requireCrossTenantRefusal(t, res.StatusCode(), res.Body)
		requireNoSessionData(t, res.Body, acct)
	})

	t.Run("should refuse another organization's admin a session's playback", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw.Gateway)
		sessionID := startSession(t, tn.Admin.API, acct)
		rec := fetchCredentials(t, gw, sessionID)
		uploaded := recordChunk(t, gw.API, sessionID, newChunk(t, 0), withUploadToken(rec.UploadToken))
		pam.RequireStatus(t, http.StatusOK, uploaded)

		// Action
		res, err := other.Admin.API.PamSessionPlaybackWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		requireCrossTenantRefusal(t, res.StatusCode(), res.Body)
		requireNoSessionData(t, res.Body, acct)
	})

	t.Run("should refuse another organization's admin a chunk's ciphertext", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := pam.NewPostgresAccount(t, tn, gw.Gateway)
		sessionID := startSession(t, tn.Admin.API, acct)
		rec := fetchCredentials(t, gw, sessionID)
		ch := newChunk(t, 0)
		uploaded := recordChunk(t, gw.API, sessionID, ch, withUploadToken(rec.UploadToken))
		pam.RequireStatus(t, http.StatusOK, uploaded)

		// Action
		res, err := other.Admin.API.PamSessionChunkCiphertextWithResponse(t.Context(), sessionID, 0)

		// Assert
		require.NoError(t, err)
		requireCrossTenantRefusal(t, res.StatusCode(), res.Body)
		require.NotContains(t, string(res.Body), ch.Sha256)
		requireNoSessionData(t, res.Body, acct)
	})

	t.Run("should refuse another organization's admin a termination and leave the session active", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, gw.Gateway))

		// Action
		res, err := other.Admin.API.TerminatePamSessionWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		requireCrossTenantRefusal(t, res.StatusCode(), res.Body)
		require.Equal(t, "active", sessionStatus(t, tn, sessionID))
	})

	t.Run("should list each organization's admin only the sessions of its own organization", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn, other := h.NewTenant(t), h.NewTenant(t)
		mine := startSession(t, tn.Admin.API, pam.NewPostgresAccount(t, tn, pam.NewConnectedGateway(t, tn).Gateway))
		theirs := startSession(t, other.Admin.API, pam.NewPostgresAccount(t, other, pam.NewConnectedGateway(t, other).Gateway))

		// Action
		seenByMe, seenByThem := listSessionIDs(t, tn.Admin.API, nil), listSessionIDs(t, other.Admin.API, nil)

		// Assert
		require.Equal(t, []uuid.UUID{mine}, seenByMe)
		require.Equal(t, []uuid.UUID{theirs}, seenByThem)
	})
}
