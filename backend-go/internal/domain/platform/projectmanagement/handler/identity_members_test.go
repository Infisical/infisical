package handler_test

import (
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectmanagement/handler"
	pmtest "github.com/infisical/api/internal/domain/platform/projectmanagement/testing"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

func TestIdentityMembershipRoutes(t *testing.T) {
	f := pmtest.NewIdentityMembersFixture(t)
	log := slog.New(slog.DiscardHandler)
	mux, spec, events := chi.NewRouter(), route.NewSpec(), &roleAudit{}
	h := handler.New(f.Management, events)
	var modes []auth.AuthMode
	var limit route.RateLimit
	router := route.NewRouter(mux, &route.Hooks{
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
					limit = b
					next.ServeHTTP(w, r)
				})
			}
		},
	}, spec)
	router.Route("/api/v1/projects", func(r *route.Router) { h.RegisterIdentityMembers(r); h.RegisterLegacyIdentityMembers(r, false) })
	router.Route("/api/v2/workspace", func(r *route.Router) { h.RegisterLegacyIdentityMembers(r, true) })
	paths := spec.Document()["paths"].(map[string]any)
	base := "/api/v1/projects/{projectId}/memberships"
	for path, methods := range map[string]map[string]string{
		base + "/identities":                                              {"get": "listProjectIdentityMemberships"},
		base + "/identities/{identityId}":                                 {"post": "createProjectIdentityMembership", "patch": "updateProjectIdentityMembership", "delete": "deleteProjectIdentityMembership", "get": "getProjectIdentityMembershipById"},
		base + "/available-identities":                                    {"get": "listAvailableProjectIdentities"},
		"/api/v1/projects/{projectId}/identity-memberships":               {"get": ""},
		"/api/v1/projects/{projectId}/identity-memberships/{identityId}":  {"get": "", "post": "", "patch": "", "delete": ""},
		"/api/v1/projects/identity-memberships/{identityMembershipId}":    {"get": ""},
		"/api/v2/workspace/{projectId}/identity-memberships":              {"get": ""},
		"/api/v2/workspace/{projectId}/identity-memberships/{identityId}": {"get": "", "post": "", "patch": "", "delete": ""},
		"/api/v2/workspace/identity-memberships/{identityMembershipId}":   {"get": ""},
	} {
		require.Contains(t, paths, path)
		for method, id := range methods {
			require.Contains(t, paths[path], method)
			op := paths[path].(map[string]any)[method].(map[string]any)
			if id == "" {
				require.NotContains(t, op, "operationId")
			} else {
				require.Equal(t, id, op["operationId"])
			}
		}
	}
	prefix := "/api/v1/projects/" + f.Project.ID()
	list := prefix + "/memberships/identities"
	member := list + "/" + f.Target.ID.String()
	v1 := prefix + "/identity-memberships/" + f.Target.ID.String()
	v2 := "/api/v2/workspace/" + f.Project.ID() + "/identity-memberships/" + f.Target.ID.String()
	call := func(method, path, body string, status int) string {
		t.Helper()
		rec := httptest.NewRecorder()
		req := httptest.NewRequest(method, path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		mux.ServeHTTP(rec, req)
		require.Equal(t, status, rec.Code, rec.Body.String())
		return rec.Body.String()
	}
	require.JSONEq(t, `{"identityMemberships":[],"totalCount":0}`, call("GET", list, "", 200))
	require.Equal(t, route.ReadLimit, limit)
	require.Equal(t, []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth}, modes)
	available := call("GET", prefix+"/memberships/available-identities", "", 200)
	require.Contains(t, available, f.Target.ID.String())
	require.Equal(t, []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeOAuth}, modes)
	require.Contains(t, call("POST", member, `{"roles":[{"role":"viewer"}]}`, 200), f.Target.ID.String())
	require.Equal(t, route.WriteLimit, limit)
	require.Equal(t, []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken}, modes)
	id := f.Member.ID().String()
	before := f.Member.Record()
	require.Contains(t, call("GET", member, "", 200), `"activeLockoutAuthMethods":["universal-auth"]`)
	require.Contains(t, call("GET", list+"?identityName=deploy&roles=viewer", "", 200), `"totalCount":1`)
	require.Contains(t, call("GET", v1, "", 200), `"lastLoginTime":null`)
	require.NotContains(t, call("GET", v2, "", 200), `"orgId"`)
	require.Contains(t, call("GET", "/api/v1/projects/identity-memberships/"+id, "", 200), id)
	require.Contains(t, call("GET", "/api/v2/workspace/identity-memberships/"+id, "", 200), id)
	require.Contains(t, call("PATCH", member, `{"roles":[]}`, 422), "ValidationFailure")
	f.MembershipRole = "viewer"
	call("DELETE", member, "", 403)
	require.Equal(t, before, f.Member.Record())
	require.Len(t, events.events, 1)
	f.MembershipRole = "admin"
	require.Contains(t, call("PATCH", v2, `{"roles":[{"role":"member"}]}`, 200), `"projectMembershipId":"`+id+`"`)
	require.Contains(t, call("PATCH", member, `{"roles":[{"role":"viewer"}]}`, 200), `"identityMembership"`)
	call("DELETE", member, "", 200)
	call("GET", member, "", 404)
	require.Nil(t, f.Member)
	require.Len(t, events.events, 3)
	for i, want := range []audit.EventType{audit.EventTypeCreateIdentityProjectMembership, audit.EventTypeUpdateIdentityProjectMembership, audit.EventTypeDeleteIdentityProjectMembership} {
		require.Equal(t, want, events.events[i].Type)
		meta, err := json.Marshal(events.events[i].Metadata)
		require.NoError(t, err)
		require.Contains(t, string(meta), f.Target.ID.String())
	}
}
