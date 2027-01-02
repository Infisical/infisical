package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	ac "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/handler"
	pmtest "github.com/infisical/api/internal/domain/platform/projectmanagement/testing"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type roleAudit struct{ events []audit.Event }

func (a *roleAudit) Record(_ context.Context, _ *auth.Identity, in *audit.RecordInput) {
	a.events = append(a.events, in.Event)
}

func TestProjectRoleRoutesAndAliases(t *testing.T) {
	f := pmtest.NewRoleFixture(t)
	mux := chi.NewRouter()
	spec := route.NewSpec()
	a := &roleAudit{}
	h := handler.New(f.Management, a)
	var modes []auth.AuthMode
	var bucket route.RateLimit
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write,
		Auth: func(s route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					modes = s.Modes
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), f.Actor)))
				})
			}
		},
		RateLimit: func(b route.RateLimit) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					bucket = b
					next.ServeHTTP(w, req)
				})
			}
		},
	}, spec)
	r.Route("/api/v1/projects", func(r *route.Router) { h.RegisterProjectRoles(r, nil) })
	r.Route("/api/v1/workspace", func(r *route.Router) { h.RegisterWorkspaceRolesV1(r, nil) })
	r.Route("/api/v2/workspace", func(r *route.Router) { h.RegisterWorkspaceRolesV2(r, nil) })
	paths := spec.Document()["paths"].(map[string]any)
	for path, operations := range map[string]map[string]string{
		"/api/v1/projects/{projectId}/roles":                  {"post": "createProjectRoleV1", "get": "listProjectRolesV1"},
		"/api/v1/projects/{projectId}/roles/{roleId}":         {"patch": "updateProjectRoleV1", "delete": "deleteProjectRoleV1"},
		"/api/v1/projects/{projectId}/roles/slug/{roleSlug}":  {"get": "getProjectRoleBySlugV1"},
		"/api/v1/projects/roles/{roleId}":                     {"get": "getProjectRoleByIdV1"},
		"/api/v1/workspace/{projectSlug}/roles":               {"post": "", "get": ""},
		"/api/v1/workspace/{projectSlug}/roles/{roleId}":      {"patch": "", "delete": ""},
		"/api/v1/workspace/{projectSlug}/roles/slug/{slug}":   {"get": ""},
		"/api/v2/workspace/{projectId}/roles":                 {"post": "createProjectRole", "get": "listProjectRoles"},
		"/api/v2/workspace/{projectId}/roles/{roleId}":        {"patch": "updateProjectRole", "delete": "deleteProjectRole"},
		"/api/v2/workspace/{projectId}/roles/slug/{roleSlug}": {"get": "getProjectRoleBySlug"},
	} {
		require.Contains(t, paths, path)
		for method, id := range operations {
			ops := paths[path].(map[string]any)
			require.Contains(t, ops, method)
			op := ops[method].(map[string]any)
			if id == "" {
				require.NotContains(t, op, "operationId")
			} else {
				require.Equal(t, id, op["operationId"])
			}
		}
	}
	call := func(method, path, body string, status int) string {
		t.Helper()
		w := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		mux.ServeHTTP(w, req)
		require.Equal(t, status, w.Code, w.Body.String())
		return w.Body.String()
	}
	project := "/api/v1/projects/" + f.Project.ID() + "/roles"
	legacy := "/api/v1/workspace/" + f.Project.Slug() + "/roles"
	v2 := "/api/v2/workspace/" + f.Project.ID() + "/roles"
	require.NotContains(t, call(http.MethodGet, project, "", 200), `"permissions"`)
	require.Equal(t, route.ReadLimit, bucket)
	require.Equal(t, []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth}, modes)
	require.Contains(t, call(http.MethodPost, legacy, `{"slug":"admin","name":"Reserved","permissions":[]}`, 422), "reserved")
	require.Empty(t, a.events)
	rows, err := f.Roles.List(t.Context(), ac.ProjectRoles(f.Project.ID()))
	require.NoError(t, err)
	require.Empty(t, rows)

	body := call(http.MethodPost, legacy, `{"slug":"reader","name":"Reader","permissions":[{"subject":"secrets","action":"read"}]}`, 200)
	require.Equal(t, route.WriteLimit, bucket)
	require.Equal(t, []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken}, modes)
	require.NotContains(t, body, "dynamic-secrets")
	require.Contains(t, body, "readValue")
	var result struct{ Role struct{ ID uuid.UUID } }
	require.NoError(t, json.Unmarshal([]byte(body), &result))
	roleID := result.Role.ID.String()
	require.Contains(t, call(http.MethodGet, v2+"/slug/reader", "", 200), "dynamic-secrets")
	require.Contains(t, call(http.MethodGet, "/api/v1/projects/roles/"+roleID, "", 200), `"slug":"reader"`)
	require.Contains(t, call(http.MethodGet, "/api/v1/projects/roles/invalid", "", 422), "Invalid uuid")
	require.NotContains(t, call(http.MethodGet, legacy, "", 200), `"version"`)
	call(http.MethodPatch, v2+"/"+roleID, `{"name":"Rejected","permissions":[{"subject":"secrets","action":["read","readValue"]}]}`, 400)
	role, err := f.Roles.FindProjectRole(t.Context(), result.Role.ID)
	require.NoError(t, err)
	require.Equal(t, "Reader", role.Name())
	require.Len(t, a.events, 1)
	require.Contains(t, call(http.MethodPatch, v2+"/"+roleID, `{"name":"Renamed","permissions":[]}`, 200), `"permissions":[]`)
	call(http.MethodDelete, project+"/"+roleID, "", 200)
	call(http.MethodGet, legacy+"/slug/reader", "", 404)
	require.Len(t, a.events, 3)
	require.Equal(t, audit.EventTypeCreateProjectRole, a.events[0].Type)
	require.Equal(t, audit.EventTypeUpdateProjectRole, a.events[1].Type)
	require.Equal(t, audit.EventTypeDeleteProjectRole, a.events[2].Type)
}
