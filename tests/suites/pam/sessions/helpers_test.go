package sessions_test

import (
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"net/http"
	"testing"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const uploadTokenHeader = "x-gateway-upload-token"

func access(t *testing.T, c *api.ClientWithResponses, body map[string]any) *api.PamAccountAccessResponse {
	t.Helper()
	res, err := c.PamAccountAccessWithBodyWithResponse(t.Context(), "application/json", pam.JSONBody(t, body))
	require.NoError(t, err)
	return res
}

func startSession(t *testing.T, c *api.ClientWithResponses, acct pam.Account) uuid.UUID {
	t.Helper()
	res := access(t, c, map[string]any{"path": acct.Path()})
	pam.RequireStatus(t, http.StatusOK, res)
	return uuid.MustParse(res.JSON200.SessionId)
}

func sessionStatus(t *testing.T, tn *harness.Tenant, sessionID uuid.UUID) string {
	t.Helper()
	return pam.GetSession(t, tn.Admin.API, sessionID).Status
}

func listSessionIDs(t *testing.T, c *api.ClientWithResponses, params *api.ListPamSessionsParams) []uuid.UUID {
	t.Helper()
	if params == nil {
		params = &api.ListPamSessionsParams{}
	}
	res, err := c.ListPamSessionsWithResponse(t.Context(), params)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	ids := []uuid.UUID{}
	for _, s := range res.JSON200.Sessions {
		ids = append(ids, s.Id)
	}
	return ids
}

func withUploadToken(token string) api.RequestEditorFn {
	return func(_ context.Context, req *http.Request) error {
		req.Header.Set(uploadTokenHeader, token)
		return nil
	}
}

type recording struct {
	SessionKey  string
	UploadToken string
}

// The gateway's first fetch mints the session's recording key and upload token.
func fetchCredentials(t *testing.T, gw pam.ConnectedGateway, sessionID uuid.UUID) recording {
	t.Helper()
	res, err := gw.API.GetPamSessionCredentialsWithResponse(t.Context(), sessionID)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	require.NotNil(t, res.JSON200.Recording)
	return recording{SessionKey: res.JSON200.Recording.SessionKey, UploadToken: res.JSON200.Recording.UploadToken}
}

type chunk struct {
	Index      int
	Ciphertext []byte
	Sha256     string
	IV         string
}

func newChunk(t *testing.T, index int) chunk {
	t.Helper()
	ciphertext := make([]byte, 64)
	iv := make([]byte, 12)
	_, err := rand.Read(ciphertext)
	require.NoError(t, err)
	_, err = rand.Read(iv)
	require.NoError(t, err)
	sum := sha256.Sum256(ciphertext)
	return chunk{
		Index:      index,
		Ciphertext: ciphertext,
		Sha256:     base64.StdEncoding.EncodeToString(sum[:]),
		IV:         base64.StdEncoding.EncodeToString(iv),
	}
}

func recordChunk(t *testing.T, c *api.ClientWithResponses, sessionID uuid.UUID, ch chunk, editors ...api.RequestEditorFn) *api.PamSessionRecordChunkResponse {
	t.Helper()
	ciphertext := base64.StdEncoding.EncodeToString(ch.Ciphertext)
	res, err := c.PamSessionRecordChunkWithResponse(t.Context(), sessionID, api.PamSessionRecordChunkJSONRequestBody{
		ChunkIndex:       ch.Index,
		StartElapsedMs:   0,
		EndElapsedMs:     1000,
		CiphertextSha256: ch.Sha256,
		CiphertextBytes:  len(ch.Ciphertext),
		Iv:               ch.IV,
		Ciphertext:       &ciphertext,
	}, editors...)
	require.NoError(t, err)
	return res
}

func playbackChunkCount(t *testing.T, tn *harness.Tenant, sessionID uuid.UUID) int {
	t.Helper()
	res, err := tn.Admin.API.PamSessionPlaybackWithResponse(t.Context(), sessionID)
	require.NoError(t, err)
	pam.RequireStatus(t, http.StatusOK, res)
	return len(res.JSON200.Chunks)
}
