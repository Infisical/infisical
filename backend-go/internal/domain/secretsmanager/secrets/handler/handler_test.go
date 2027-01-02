package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/assert"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/secretsmanager/secrets/handler"
	"github.com/infisical/api/internal/domain/secretsmanager/secrets/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

const projectID = "3f1c7c1e-5a55-4b0e-9d0b-6f2f0f6f7a11"

type fakeSecrets struct {
	listIn *service.ListInput
	getIn  *service.GetInput
	err    error
	secret *service.ProcessedSecret
}

func (f *fakeSecrets) List(_ context.Context, _ *auth.Identity, in *service.ListInput) (*service.ListSecretsResult, error) {
	f.listIn = in
	if f.err != nil {
		return nil, f.err
	}
	return &service.ListSecretsResult{DirectSecrets: []service.ProcessedSecret{*f.secret}}, nil
}

func (f *fakeSecrets) GetByName(_ context.Context, _ *auth.Identity, in *service.GetInput) (*service.ProcessedSecret, error) {
	f.getIn = in
	if f.err != nil {
		return nil, f.err
	}
	return f.secret, nil
}

type fakeProjects struct{}

func (fakeProjects) ResolveProjectID(_ context.Context, _ uuid.UUID, id, slug *string) (string, error) {
	if id != nil && *id != "" {
		return *id, nil
	}
	if slug != nil && *slug == "my-project" {
		return projectID, nil
	}
	return "", errutil.BadRequest("You must provide projectSlug or workspaceId")
}

type auditEntry struct {
	projectID string
	kind      audit.EventType
	metadata  map[string]any
}

type fakeRecorder struct{ entries []auditEntry }

func (f *fakeRecorder) Audit(_ context.Context, _ *auth.Identity, projectID string, kind audit.EventType, metadata map[string]any) {
	f.entries = append(f.entries, auditEntry{projectID, kind, metadata})
}

type harness struct {
	mux      *chi.Mux
	secrets  *fakeSecrets
	recorder *fakeRecorder
}

func newHarness(t *testing.T) *harness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	created := time.Date(2025, 1, 2, 3, 4, 5, 6_000_000, time.UTC)
	secret := &service.ProcessedSecret{
		Secret: &service.Secret{
			ID: uuid.MustParse("11111111-1111-1111-1111-111111111111"), Key: "DB_URL", Type: "shared", Version: 3,
			CreatedAt: created, UpdatedAt: created,
		},
		Environment: "dev", SecretPath: "/app", Value: "postgres://", Comment: "primary",
	}
	h := &harness{mux: chi.NewRouter(), secrets: &fakeSecrets{secret: secret}, recorder: &fakeRecorder{}}
	actor := &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	ew := httpx.NewErrorWriter(logger)
	r := route.NewRouter(h.mux, &route.Hooks{
		WriteError: ew.Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
				})
			}
		},
	}, nil)
	hd := handler.New(h.secrets, fakeProjects{}, h.recorder)
	r.Route("/api/v4/secrets", hd.RegisterV4)
	r.Route("/api/v3/secrets", hd.RegisterV3)
	return h
}

func (h *harness) get(t *testing.T, method, path string) (int, map[string]any) {
	t.Helper()
	rec := httptest.NewRecorder()
	h.mux.ServeHTTP(rec, httptest.NewRequest(method, path, nil))
	var out map[string]any
	_ = json.Unmarshal(rec.Body.Bytes(), &out)
	return rec.Code, out
}

func TestListV4_DefaultsAndWireShape(t *testing.T) {
	h := newHarness(t)
	status, out := h.get(t, http.MethodGet, "/api/v4/secrets?projectId="+projectID+"&environment=dev&secretPath=/app/")
	require.Equal(t, http.StatusOK, status, out)

	in := h.secrets.listIn
	assert.Equal(t, "/app", in.SecretPath)
	assert.True(t, in.ViewSecretValue)
	assert.True(t, in.ExpandSecretReferences)
	assert.True(t, in.IncludeImports)
	assert.False(t, in.Recursive)
	assert.Equal(t, service.PersonalOverridesNeverInclude, in.PersonalOverrides)

	secrets := out["secrets"].([]any)
	require.Len(t, secrets, 1)
	secret := secrets[0].(map[string]any)
	assert.Equal(t, "DB_URL", secret["secretKey"])
	assert.Equal(t, secret["id"], secret["_id"])
	assert.Equal(t, projectID, secret["workspace"])
	assert.Equal(t, "2025-01-02T03:04:05.006Z", secret["createdAt"])
	assert.Equal(t, false, secret["secretValueHidden"])
	assert.Equal(t, []any{}, out["imports"])

	require.Len(t, h.recorder.entries, 1)
	assert.Equal(t, audit.EventTypeGetSecrets, h.recorder.entries[0].kind)
	assert.Equal(t, 1, h.recorder.entries[0].metadata["numberOfSecrets"])
}

func TestListV4_PersonalOverridesAndFilters(t *testing.T) {
	h := newHarness(t)
	status, _ := h.get(t, http.MethodGet, "/api/v4/secrets?projectId="+projectID+
		"&environment=dev&includePersonalOverrides=true&includeImports=false&tagSlugs=a,%20b&metadataFilter=key=team,value=core|key=x")
	require.Equal(t, http.StatusOK, status)
	in := h.secrets.listIn
	assert.Equal(t, service.PersonalOverridesPriority, in.PersonalOverrides)
	assert.False(t, in.IncludeImports)
	assert.Equal(t, []string{"a", "b"}, in.TagSlugs)
	assert.Equal(t, []service.MetadataFilter{{Key: "team", Value: "core"}}, in.MetadataFilter)
}

func TestListV3_DefaultsAndProjectSlug(t *testing.T) {
	h := newHarness(t)
	status, out := h.get(t, http.MethodGet, "/api/v3/secrets/raw?workspaceSlug=my-project&environment=dev")
	require.Equal(t, http.StatusOK, status, out)
	in := h.secrets.listIn
	assert.Equal(t, projectID, in.ProjectID)
	assert.False(t, in.ExpandSecretReferences)
	assert.False(t, in.IncludeImports)
	assert.Equal(t, service.PersonalOverridesIncludeAll, in.PersonalOverrides)
	assert.NotContains(t, out, "imports")
}

func TestListV3_RejectsMissingEnvironment(t *testing.T) {
	h := newHarness(t)
	status, out := h.get(t, http.MethodGet, "/api/v3/secrets/raw?workspaceId="+projectID)
	assert.Equal(t, http.StatusBadRequest, status)
	assert.Equal(t, "Missing project id or environment", out["message"])
	assert.Nil(t, h.secrets.listIn)
	assert.Empty(t, h.recorder.entries)
}

func TestGetV4_AuditsAndReturnsSecret(t *testing.T) {
	h := newHarness(t)
	status, out := h.get(t, http.MethodGet, "/api/v4/secrets/DB_URL?projectId="+projectID+"&environment=dev")
	require.Equal(t, http.StatusOK, status, out)
	assert.Equal(t, "DB_URL", h.secrets.getIn.SecretName)
	assert.Equal(t, "shared", h.secrets.getIn.Type)
	assert.True(t, h.secrets.getIn.IncludeImports)
	assert.Equal(t, "postgres://", out["secret"].(map[string]any)["secretValue"])
	require.Len(t, h.recorder.entries, 1)
	assert.Equal(t, audit.EventTypeGetSecret, h.recorder.entries[0].kind)
}

func TestGet_ServiceErrorIsNotAudited(t *testing.T) {
	h := newHarness(t)
	h.secrets.err = errutil.Forbidden("Permission denied to access this secret")
	status, out := h.get(t, http.MethodGet, "/api/v4/secrets/DB_URL?projectId="+projectID+"&environment=dev")
	assert.Equal(t, http.StatusForbidden, status)
	assert.Equal(t, "Permission denied to access this secret", out["message"])
	assert.Empty(t, h.recorder.entries)
}

func TestUnportedRoutesAnswer501(t *testing.T) {
	h := newHarness(t)
	for _, tc := range []struct{ method, path string }{
		{http.MethodPost, "/api/v4/secrets/DB_URL"},
		{http.MethodPatch, "/api/v4/secrets/batch"},
		{http.MethodGet, "/api/v4/secrets/id/abc"},
		{http.MethodPost, "/api/v3/secrets/batch/raw"},
	} {
		status, out := h.get(t, tc.method, tc.path)
		assert.Equal(t, http.StatusNotImplemented, status, tc.path)
		assert.Equal(t, "NotImplemented", out["error"], tc.path)
	}
}
