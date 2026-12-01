package sessions_test

import (
	"bytes"
	"context"
	"crypto/rand"
	"crypto/sha256"
	"encoding/base64"
	"encoding/json"
	"net/http"
	"testing"
	"time"

	"github.com/Infisical/infisical/tests/clients/api"
	"github.com/Infisical/infisical/tests/fixture"
	"github.com/Infisical/infisical/tests/fixture/pam"
	"github.com/Infisical/infisical/tests/harness"
	"github.com/Infisical/infisical/tests/internal/apierr"
	"github.com/Infisical/infisical/tests/internal/id"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"
)

const uploadTokenHeader = "x-gateway-upload-token"

func requireStatus(t *testing.T, want, got int, body []byte) {
	t.Helper()
	require.Equalf(t, want, got, "body: %s", apierr.Body(body))
}

func jsonBody(t *testing.T, v any) *bytes.Reader {
	t.Helper()
	raw, err := json.Marshal(v)
	require.NoError(t, err)
	return bytes.NewReader(raw)
}

// newAccount creates a PostgreSQL account in a new folder, on a template bound to the gateway.
func newAccount(t *testing.T, tn *harness.Tenant, gw pam.Gateway, opts ...pam.Option) pam.Account {
	t.Helper()
	return pam.NewAccount(t, tn, fixture.OpenPostgresTarget(t, tn), pam.NewFolder(t, tn), pam.NewTemplate(t, tn, gw, opts...))
}

func access(t *testing.T, c *api.ClientWithResponses, body map[string]any) *api.PamAccountAccessResponse {
	t.Helper()
	res, err := c.PamAccountAccessWithBodyWithResponse(t.Context(), "application/json", jsonBody(t, body))
	require.NoError(t, err)
	return res
}

func startSession(t *testing.T, c *api.ClientWithResponses, acct pam.Account) uuid.UUID {
	t.Helper()
	res := access(t, c, map[string]any{"path": acct.Path()})
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return uuid.MustParse(res.JSON200.SessionId)
}

type session struct {
	ID          uuid.UUID  `json:"id"`
	AccountID   *uuid.UUID `json:"accountId"`
	AccountName string     `json:"accountName"`
	UserID      *uuid.UUID `json:"userId"`
	IdentityID  *uuid.UUID `json:"identityId"`
	ActorEmail  string     `json:"actorEmail"`
	GatewayID   *uuid.UUID `json:"gatewayId"`
	FolderName  *string    `json:"folderName"`
	Reason      *string    `json:"reason"`
	Status      string     `json:"status"`
	ExpiresAt   time.Time  `json:"expiresAt"`
	StartedAt   *time.Time `json:"startedAt"`
	EndedAt     *time.Time `json:"endedAt"`
}

func getSession(t *testing.T, c *api.ClientWithResponses, sessionID uuid.UUID) session {
	t.Helper()
	res, err := c.GetPamSessionWithResponse(t.Context(), sessionID)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	var out struct {
		Session session `json:"session"`
	}
	require.NoError(t, json.Unmarshal(res.Body, &out))
	return out.Session
}

func sessionStatus(t *testing.T, tn *harness.Tenant, sessionID uuid.UUID) string {
	t.Helper()
	return getSession(t, tn.Admin.API, sessionID).Status
}

func listSessionIDs(t *testing.T, c *api.ClientWithResponses, params *api.ListPamSessionsParams) []uuid.UUID {
	t.Helper()
	if params == nil {
		params = &api.ListPamSessionsParams{}
	}
	res, err := c.ListPamSessionsWithResponse(t.Context(), params)
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	ids := []uuid.UUID{}
	for _, s := range res.JSON200.Sessions {
		ids = append(ids, s.Id)
	}
	return ids
}

func pamUser(t *testing.T, tn *harness.Tenant, folder pam.Folder, role api.AddPamFolderUserMemberJSONBodyRole) *harness.Principal {
	t.Helper()
	u := tn.NewUser(t, harness.WithName("u"+id.Short()))
	ids := []uuid.UUID{u.ID}
	product, err := tn.Admin.API.AddPamProductUserMembersWithResponse(t.Context(), api.AddPamProductUserMembersJSONRequestBody{
		Role: api.AddPamProductUserMembersJSONBodyRoleMember, UserIds: &ids,
	})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, product.StatusCode(), product.Body)
	if role == "" {
		return u
	}
	res, err := tn.Admin.API.AddPamFolderUserMemberWithResponse(t.Context(), folder.ID, u.ID,
		api.AddPamFolderUserMemberJSONRequestBody{Role: role})
	require.NoError(t, err)
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return u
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
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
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
	requireStatus(t, http.StatusOK, res.StatusCode(), res.Body)
	return len(res.JSON200.Chunks)
}
