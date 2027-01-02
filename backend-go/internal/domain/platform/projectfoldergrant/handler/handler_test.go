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

	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/handler"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/models"
	"github.com/infisical/api/internal/domain/platform/projectfoldergrant/service"
	projectfoldergranttest "github.com/infisical/api/internal/domain/platform/projectfoldergrant/testing"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type deps struct {
	org, folder uuid.UUID
	audits      []auditlog.RecordInput
}

func (*deps) Authorize(context.Context, *auth.Identity, string, service.Action, *service.Scope) error {
	return nil
}
func (*deps) AllowsSharing(context.Context, uuid.UUID) (bool, error) { return true, nil }
func (*deps) HasSharing(context.Context, string) bool                { return true }
func (*deps) InvalidateProject(context.Context, string) error        { return nil }
func (d *deps) Find(context.Context, string) (*service.Project, error) {
	return &service.Project{OrgID: d.org}, nil
}
func (d *deps) Record(_ context.Context, _ *auth.Identity, in *auditlog.RecordInput) {
	d.audits = append(d.audits, *in)
}

type folders struct{ d *deps }

func (f folders) Find(context.Context, string, service.Scope) (uuid.UUID, error) {
	return f.d.folder, nil
}
func (f folders) Locations(context.Context, string, []uuid.UUID) (map[uuid.UUID]service.Location, error) {
	return map[uuid.UUID]service.Location{f.d.folder: {Scope: service.Scope{Environment: "prod", Path: "/one"}}}, nil
}

func TestFolderGrantRoutes(t *testing.T) {
	d := &deps{org: uuid.New(), folder: uuid.New()}
	fake := projectfoldergranttest.NewFakeStore()
	fake.SetListings(models.Listing{OtherProjectName: "Target"}, models.Listing{OtherProjectName: "Source", OtherProjectSlug: "source"})
	svc := service.New(t.Context(), slog.Default(), &service.Deps{
		Store: fake, Permission: d, Organization: d, Plan: d, Folders: folders{d}, Projects: d, SecretCache: d,
	})
	mux := chi.NewRouter()
	spec := route.NewSpec()
	writer := httpx.NewErrorWriter(slog.Default())
	var authModes [][]auth.AuthMode
	var limits []route.RateLimit
	r := route.NewRouter(mux, &route.Hooks{WriteError: writer.Write, Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
		authModes = append(authModes, spec.Modes)
		require.False(t, spec.AllowNoOrg)
		return func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
				if req.Header.Get("Authorization") == "" {
					writer.Write(w, req, errutil.Unauthorized("Token missing"))
					return
				}
				next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), &auth.Identity{OrgID: d.org})))
			})
		}
	}, RateLimit: func(limit route.RateLimit) func(http.Handler) http.Handler {
		limits = append(limits, limit)
		return func(next http.Handler) http.Handler { return next }
	}}, spec)
	const prefix = "/api/v1/project-folder-grants"
	handler.New(svc, d).Register(r)
	read := []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth}
	write := []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken}
	require.Equal(t, [][]auth.AuthMode{read, read, write, read, write}, authModes)
	require.Equal(t, []route.RateLimit{route.ReadLimit, route.ReadLimit, route.WriteLimit, route.ReadLimit, route.WriteLimit}, limits)
	schema, err := json.Marshal(spec.Document())
	require.NoError(t, err)
	require.Contains(t, string(schema), `"`+prefix+`":`)
	for _, id := range []string{"listProjectFolderGrants", "listReceivedProjectFolderGrants", "createProjectFolderGrant", "getProjectFolderGrantUsage", "deleteProjectFolderGrant"} {
		require.Contains(t, string(schema), `"operationId":"`+id+`"`)
	}
	request := func(method, path, body string, auth bool, status int) string {
		t.Helper()
		req := httptest.NewRequest(method, prefix+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		if auth {
			req.Header.Set("Authorization", "Bearer fixture")
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		require.Equal(t, status, w.Code, w.Body.String())
		return w.Body.String()
	}
	create := `{"sourceProjectId":"source","targetProjectId":"target","environment":"prod","secretPath":"//one/"}`
	request(http.MethodPost, "", create, false, 401)
	request(http.MethodPost, "", "{}", true, 422)
	invalid := request(http.MethodPost, "", `{"sourceProjectId":null,"environment":1}`, true, 422)
	require.Contains(t, invalid, "Expected string, received null")
	require.Contains(t, invalid, "Expected string, received number")
	require.JSONEq(t, `{"grants":[]}`, request(http.MethodGet, "?sourceProjectId=source", "", true, 200))
	require.Empty(t, d.audits)
	raw := request(http.MethodPost, "", create, true, 200)
	var output struct {
		Grant struct {
			ID string `json:"id"`
		} `json:"grant"`
	}
	require.NoError(t, json.Unmarshal([]byte(raw), &output))
	id := output.Grant.ID
	require.NotEmpty(t, id)
	require.Contains(t, request(http.MethodGet, "?sourceProjectId=source", "", true, 200), `"targetProjectName":"Target"`)
	incoming := request(http.MethodGet, "/received?targetProjectId=target", "", true, 200)
	require.Contains(t, incoming, `"sourceProjectSlug":"source"`)
	require.Contains(t, incoming, `"secretPath":"/one"`)
	require.Contains(t, incoming, `"id":"`+id+`"`)
	require.JSONEq(t, `{"importCount":0,"referenceCount":0}`, request(http.MethodGet, "/"+id+"/usage?sourceProjectId=source", "", true, 200))
	request(http.MethodDelete, "/bad?sourceProjectId=source", "", true, 422)
	request(http.MethodDelete, "/"+id+"?sourceProjectId=other", "", true, 404)
	retained, err := fake.Find(t.Context(), uuid.MustParse(id))
	require.NoError(t, err)
	require.NotNil(t, retained)
	require.Len(t, d.audits, 1)
	require.JSONEq(t, raw, request(http.MethodDelete, "/"+id+"?sourceProjectId=source", "", true, 200))
	require.JSONEq(t, `{"grants":[]}`, request(http.MethodGet, "/received?targetProjectId=target", "", true, 200))
	require.Len(t, d.audits, 2)
	require.Equal(t, auditlog.EventTypeCreateProjectFolderGrant, d.audits[0].Event.Type)
	require.Equal(t, "//one/", d.audits[0].Event.Metadata.(auditlog.CreateProjectFolderGrantEventMetadata).SecretPath)
	require.Equal(t, auditlog.EventTypeDeleteProjectFolderGrant, d.audits[1].Event.Type)
	require.Equal(t, "/one", d.audits[1].Event.Metadata.(auditlog.DeleteProjectFolderGrantEventMetadata).SecretPath)
}
