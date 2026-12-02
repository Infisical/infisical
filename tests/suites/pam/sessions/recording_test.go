package sessions_test

import (
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/stretchr/testify/require"
)

func TestPamSessionRecording_StorageBackends(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should list every recording backend, the same to a user as to a gateway", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)

		// Action
		asUser, err := tn.Admin.API.PamSessionRecordingStorageBackendsWithResponse(t.Context())
		require.NoError(t, err)
		asGateway, err := gw.API.PamSessionRecordingStorageBackendsWithResponse(t.Context())
		require.NoError(t, err)

		// Assert
		requireStatus(t, http.StatusOK, asUser.StatusCode(), asUser.Body)
		requireStatus(t, http.StatusOK, asGateway.StatusCode(), asGateway.Body)
		require.ElementsMatch(t, []string{"postgres", "aws-s3", "azure-blob"}, asUser.JSON200.Backends)
		require.Equal(t, asUser.JSON200.Backends, asGateway.JSON200.Backends)
	})
}

func TestPamSessionRecording_Chunks(t *testing.T) {
	t.Parallel()
	h := harness.From(t)

	t.Run("should store a chunk the session's gateway uploads and play it back byte for byte to the folder's auditor", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)
		sessionID := startSession(t, tn.Admin.API, acct)
		rec := fetchCredentials(t, gw, sessionID)
		ch := newChunk(t, 0)
		auditor := pamUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleAuditor)

		// Action
		res := recordChunk(t, gw.API, sessionID, ch, withUploadToken(rec.UploadToken))

		// Assert
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.Equal(t, "postgres", res.JSON200.StorageBackend)
		playback, err := auditor.API.PamSessionPlaybackWithResponse(t.Context(), sessionID)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, playback.StatusCode(), playback.Body)
		require.Equal(t, rec.SessionKey, playback.JSON200.SessionKey)
		require.False(t, playback.JSON200.SessionComplete)
		require.Len(t, playback.JSON200.Chunks, 1)
		require.Equal(t, ch.Sha256, playback.JSON200.Chunks[0].CiphertextSha256)
		require.Equal(t, ch.IV, playback.JSON200.Chunks[0].Iv)
		ciphertext, err := auditor.API.PamSessionChunkCiphertextWithResponse(t.Context(), sessionID, 0)
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, ciphertext.StatusCode(), ciphertext.Body)
		require.Equal(t, ch.Ciphertext, ciphertext.Body)
	})

	t.Run("should report playback complete once the session is terminated", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))
		fetchCredentials(t, gw, sessionID)
		terminate(t, tn.Admin.API, sessionID)

		// Action
		res, err := tn.Admin.API.PamSessionPlaybackWithResponse(t.Context(), sessionID)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
		require.True(t, res.JSON200.SessionComplete)
	})

	t.Run("should refuse with 400 and store nothing when the upload token header is missing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))
		fetchCredentials(t, gw, sessionID)

		// Action
		res := recordChunk(t, gw.API, sessionID, newChunk(t, 0))

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Missing x-gateway-upload-token header: required for chunk upload", apierr.Message(res.Body))
		require.Zero(t, playbackChunkCount(t, tn, sessionID))
	})

	t.Run("should refuse with 400 and store nothing when the upload token is another session's", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)
		sessionID, otherID := startSession(t, tn.Admin.API, acct), startSession(t, tn.Admin.API, acct)
		fetchCredentials(t, gw, sessionID)
		other := fetchCredentials(t, gw, otherID)

		// Action
		res := recordChunk(t, gw.API, sessionID, newChunk(t, 0), withUploadToken(other.UploadToken))

		// Assert
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Invalid upload token", apierr.Message(res.Body))
		require.Zero(t, playbackChunkCount(t, tn, sessionID))
	})

	t.Run("should refuse with 403 and store nothing when another gateway uploads with the right token", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw, intruder := pam.NewConnectedGateway(t, tn), pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))
		rec := fetchCredentials(t, gw, sessionID)

		// Action
		res := recordChunk(t, intruder.API, sessionID, newChunk(t, 0), withUploadToken(rec.UploadToken))

		// Assert
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Equal(t, "Gateway not authorized for this session", apierr.Message(res.Body))
		require.Zero(t, playbackChunkCount(t, tn, sessionID))
	})

	t.Run("should refuse a user's token with 403 and store nothing", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))
		rec := fetchCredentials(t, gw, sessionID)

		// Action
		res := recordChunk(t, tn.Admin.API, sessionID, newChunk(t, 0), withUploadToken(rec.UploadToken))

		// Assert
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Zero(t, playbackChunkCount(t, tn, sessionID))
	})

	t.Run("should refuse with 400 a presigned upload for an account that records to postgres", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))
		rec := fetchCredentials(t, gw, sessionID)

		// Action
		res, err := gw.API.PamSessionChunkPresignedPutWithResponse(t.Context(), sessionID,
			api.PamSessionChunkPresignedPutJSONRequestBody{ChunkIndex: 0, CiphertextBytes: 64}, withUploadToken(rec.UploadToken))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusBadRequest, res.StatusCode(), res.Body)
		require.Equal(t, "Account is not configured for object-storage recordings. Gateway should POST ciphertext to /chunks instead.",
			apierr.Message(res.Body))
	})

	t.Run("should refuse with 403 a presigned upload from another gateway", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw, intruder := pam.NewConnectedGateway(t, tn), pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))
		rec := fetchCredentials(t, gw, sessionID)

		// Action
		res, err := intruder.API.PamSessionChunkPresignedPutWithResponse(t.Context(), sessionID,
			api.PamSessionChunkPresignedPutJSONRequestBody{ChunkIndex: 0, CiphertextBytes: 64}, withUploadToken(rec.UploadToken))

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusForbidden, res.StatusCode(), res.Body)
		require.Equal(t, "Gateway not authorized for this session", apierr.Message(res.Body))
	})

	t.Run("should refuse playback and ciphertext with 403 to the folder's connector, who may not view sessions", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		acct := newAccount(t, tn, gw.Gateway)
		sessionID := startSession(t, tn.Admin.API, acct)
		rec := fetchCredentials(t, gw, sessionID)
		uploaded := recordChunk(t, gw.API, sessionID, newChunk(t, 0), withUploadToken(rec.UploadToken))
		requireStatus(t, http.StatusOK, uploaded.StatusCode(), uploaded.Body)
		connector := pamUser(t, tn, acct.Folder, api.AddPamFolderUserMemberJSONBodyRoleConnector)

		// Action
		playback, err := connector.API.PamSessionPlaybackWithResponse(t.Context(), sessionID)
		require.NoError(t, err)
		ciphertext, err := connector.API.PamSessionChunkCiphertextWithResponse(t.Context(), sessionID, 0)
		require.NoError(t, err)

		// Assert
		requireStatus(t, http.StatusForbidden, playback.StatusCode(), playback.Body)
		requireStatus(t, http.StatusForbidden, ciphertext.StatusCode(), ciphertext.Body)
	})

	t.Run("should answer 404 for a chunk index the gateway never uploaded", func(t *testing.T) {
		t.Parallel()

		// Setup
		tn := h.NewTenant(t)
		gw := pam.NewConnectedGateway(t, tn)
		sessionID := startSession(t, tn.Admin.API, newAccount(t, tn, gw.Gateway))
		fetchCredentials(t, gw, sessionID)

		// Action
		res, err := tn.Admin.API.PamSessionChunkCiphertextWithResponse(t.Context(), sessionID, 7)

		// Assert
		require.NoError(t, err)
		requireStatus(t, http.StatusNotFound, res.StatusCode(), res.Body)
		require.Equal(t, "Chunk 7 not found", apierr.Message(res.Body))
	})
}
