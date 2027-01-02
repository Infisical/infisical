package handler_test

import (
	"context"
	"encoding/base64"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectbot/handler"
	"github.com/infisical/api/internal/domain/platform/projectbot/service"
	projectbottest "github.com/infisical/api/internal/domain/platform/projectbot/testing"
	projectmodels "github.com/infisical/api/internal/domain/platform/projects/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/crypto/fips"
	"github.com/infisical/api/internal/platform/crypto/rootkey"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type projectReader struct{ project *projectmodels.Project }

func (p projectReader) FindProject(context.Context, string) (*projectmodels.Project, error) {
	return p.project, nil
}

func (p projectReader) FindByBotID(context.Context, string) (*projectmodels.Project, error) {
	return p.project, nil
}

func (projectReader) AssertIntegrations(context.Context, *auth.Identity, string, service.Action) error {
	return nil
}

func TestRegister_BotRoutes(t *testing.T) {
	fips.SetForTest(false)
	t.Cleanup(fips.ResetForTest)
	const path = "/api/v1/bot"
	const projectID = "test-project"
	sender := uuid.New()
	identity := &auth.Identity{ActorID: sender}
	project := projectReader{project: projectmodels.Restore(projectmodels.Record{ID: projectID, Version: 1})}
	db := projectbottest.NewFakeStore()
	log := slog.New(slog.NewTextHandler(io.Discard, nil))
	cipher := rootkey.New(rootkey.Keys{RootEncryptionKey: base64.StdEncoding.EncodeToString(make([]byte, 32))}, rootkey.Keys{})
	svc := service.New(t.Context(), log, &service.Deps{Store: db, Projects: project, Permission: project, Cipher: cipher})
	mux := chi.NewRouter()
	spec := route.NewSpec()
	spec.DocumentHiddenRoutes = true
	var buckets []route.RateLimit
	router := route.NewRouter(mux, &route.Hooks{
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			require.Equal(t, []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeOAuth}, spec.Modes)
			require.False(t, spec.AllowNoOrg)
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), identity)))
				})
			}
		},
		RateLimit: func(bucket route.RateLimit) func(http.Handler) http.Handler {
			buckets = append(buckets, bucket)
			return func(next http.Handler) http.Handler { return next }
		},
		WriteError: httpx.NewErrorWriter(log).Write,
	}, spec)
	router.Route(path, handler.New(svc).Register)
	require.Equal(t, []route.RateLimit{route.ReadLimit, route.WriteLimit}, buckets)
	doc, err := json.Marshal(spec.Document())
	require.NoError(t, err)
	require.Contains(t, string(doc), `"operationId":"getProjectBot"`)
	require.Contains(t, string(doc), `"operationId":"updateProjectBotActiveState"`)

	got := request(t, mux, http.MethodGet, path+"/%20"+projectID+"%20", "", http.StatusOK)
	bot := getBot(t, got)
	require.Equal(t, projectID, bot["projectId"])
	require.Equal(t, false, bot["isActive"])
	require.Nil(t, bot["encryptedProjectKey"])
	require.Nil(t, bot["encryptedProjectKeyNonce"])
	require.Nil(t, bot["senderId"])
	require.Regexp(t, `\.\d{3}Z$`, bot["createdAt"])
	for _, hidden := range []string{"iv", "tag", "algorithm", "keyEncoding", "encryptedPrivateKey", "sender"} {
		require.NotContains(t, bot, hidden)
	}
	id, ok := bot["id"].(string)
	require.True(t, ok)
	target := path + "/" + id + "/active"
	for _, body := range []string{
		`{}`, `{"isActive":null}`, `{"isActive":"false"}`, `{"isActive":false,"botKey":null}`,
		`{"isActive":false,"botKey":{"nonce":null}}`,
	} {
		out := request(t, mux, http.MethodPatch, target, body, http.StatusUnprocessableEntity)
		require.Equal(t, "ValidationFailure", out["error"])
	}
	out := request(t, mux, http.MethodPatch, target, `{"isActive":true,"botKey":{"nonce":"   "}}`, http.StatusNotFound)
	require.Equal(t, "NotFound", out["error"])
	require.Equal(t, bot, getBot(t, request(t, mux, http.MethodGet, path+"/"+projectID, "", http.StatusOK)))

	active := getBot(t, request(t, mux, http.MethodPatch, target, `{"isActive":true,"botKey":{"nonce":" nonce ","encryptedKey":" ciphertext "}}`, http.StatusOK))
	require.Equal(t, true, active["isActive"])
	require.Equal(t, "nonce", active["encryptedProjectKeyNonce"])
	require.Equal(t, "ciphertext", active["encryptedProjectKey"])
	require.Equal(t, sender.String(), active["senderId"])
	inactive := getBot(t, request(t, mux, http.MethodPatch, target, `{"isActive":false}`, http.StatusOK))
	require.Equal(t, false, inactive["isActive"])
	require.Nil(t, inactive["encryptedProjectKey"])
	require.Nil(t, inactive["encryptedProjectKeyNonce"])
	require.Equal(t, sender.String(), inactive["senderId"])
}

func getBot(t *testing.T, response map[string]any) map[string]any {
	t.Helper()
	bot, ok := response["bot"].(map[string]any)
	require.True(t, ok)
	return bot
}

func request(t *testing.T, mux http.Handler, method, path, body string, status int) map[string]any {
	t.Helper()
	req := httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	res := httptest.NewRecorder()
	mux.ServeHTTP(res, req)
	require.Equal(t, status, res.Code, res.Body.String())
	var data map[string]any
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &data))
	return data
}
