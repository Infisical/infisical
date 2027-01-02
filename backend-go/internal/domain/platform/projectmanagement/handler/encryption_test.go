package handler_test

import (
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectmanagement/handler"
	pmtest "github.com/infisical/api/internal/domain/platform/projectmanagement/testing"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func TestProjectEncryption_RoutesAndAudits(t *testing.T) {
	f := pmtest.NewEncryptionFixture(t)
	log := slog.New(slog.DiscardHandler)
	mux, spec, audit := chi.NewRouter(), route.NewSpec(), &roleAudit{}
	var modes []auth.AuthMode
	var bucket route.RateLimit
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(log).Write,
		Auth: func(a route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					modes = a.Modes
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), f.Actor)))
				})
			}
		},
		RateLimit: func(b route.RateLimit) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					bucket = b
					next.ServeHTTP(w, r)
				})
			}
		},
	}, spec)
	r.Route("/api/v1/projects", handler.New(f.Management, audit).RegisterEncryption)
	paths := spec.Document()["paths"].(map[string]any)
	base := "/api/v1/projects/{projectId}/kms"
	for i, op := range []struct{ path, method, id string }{
		{base, "get", "getProjectKmsKey"},
		{base, "patch", "updateProjectKmsKey"},
		{base + "/backup", "get", "getProjectKmsBackup"},
		{base + "/backup", "post", "loadProjectKmsBackup"},
	} {
		require.Contains(t, paths, op.path)
		got := paths[op.path].(map[string]any)[op.method].(map[string]any)
		require.Equal(t, op.id, got["operationId"], "operation %d", i)
	}
	url := "/api/v1/projects/" + f.Project.ID() + "/kms"
	call := func(method, path, body string, status int, wantLimit route.RateLimit, wantModes ...auth.AuthMode) string {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(method, url+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		mux.ServeHTTP(rec, req)
		require.Equal(t, status, rec.Code, rec.Body.String())
		require.Equal(t, wantLimit, bucket)
		require.Equal(t, wantModes, modes)
		return rec.Body.String()
	}
	jwt := auth.AuthModeJWT
	internal := `{"secretManagerKmsKey":{"id":"` + f.Internal.ID + `","name":"internal","isExternal":false}}`
	require.JSONEq(t, internal, call("GET", "", "", 200, route.ReadLimit, jwt, auth.AuthModeOAuth))
	require.Empty(t, audit.events)
	f.MembershipRole = "viewer"
	patch := `{"kms":{"type":"external","kmsId":"` + f.External.ID + `"}}`
	require.Contains(t, call("PATCH", "", patch, 403, route.WriteLimit, jwt), "You are not allowed to edit on kms")
	require.Contains(t, call("POST", "/backup", `{"backup":""}`, 422, route.WriteLimit, jwt), "ValidationFailure")
	require.Equal(t, f.Internal, f.Current)
	require.Equal(t, []string{"current"}, f.Calls)
	require.Empty(t, audit.events)
	f.MembershipRole = "admin"
	require.JSONEq(t, `{"secretManagerKmsKey":{"id":"`+f.External.ID+`","name":"aws","isExternal":true}}`,
		call("PATCH", "", patch, 200, route.WriteLimit, jwt))
	require.JSONEq(t, `{"secretManager":"`+pmtest.BackupFixture+`"}`, call("GET", "/backup", "", 200, route.ReadLimit, jwt))
	require.JSONEq(t, internal, call("POST", "/backup", `{"backup":"`+pmtest.BackupFixture+`"}`, 200, route.WriteLimit, jwt))
	require.Equal(t, []auditlog.Event{
		{Type: auditlog.EventTypeUpdateProjectKms, Metadata: auditlog.UpdateProjectKmsEventMetadata{
			SecretManagerKmsKey: auditlog.UpdateProjectKmsEventMetadataSecretManagerKmsKey{ID: f.External.ID, Name: "aws"},
		}},
		{Type: auditlog.EventTypeGetProjectKmsBackup, Metadata: struct{}{}},
		{Type: auditlog.EventTypeLoadProjectKmsBackup, Metadata: struct{}{}},
	}, audit.events)
}
