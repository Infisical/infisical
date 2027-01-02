package handler

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	accessservice "github.com/infisical/api/internal/domain/platform/accesscontrol/service"
	accesstest "github.com/infisical/api/internal/domain/platform/accesscontrol/testing"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/models"
	"github.com/infisical/api/internal/domain/platform/additionalprivilege/service"
	privtest "github.com/infisical/api/internal/domain/platform/additionalprivilege/testing"
	license "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/casl"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fixturePermission struct{}

func (fixturePermission) Rules(context.Context, *auth.Identity, string) (*casl.Ability, error) {
	return casl.NewAbility([]casl.Rule{{Action: casl.StringList{"read", "edit", "grant-privileges"}, Subject: casl.StringList{"identity"}}})
}
func (fixturePermission) AssertFolderGrantBoundaryAvailable(context.Context, *auth.Identity, string) error {
	return nil
}
func (fixturePermission) HasDirectMembership(context.Context, uuid.UUID, string, access.Actor, bool) (bool, error) {
	return true, nil
}
func (fixturePermission) ProjectResourceLimits(context.Context, uuid.UUID) license.ResourceLimits {
	return license.NoResourceLimits()
}

func TestRegister_IdentityPrivilegeLifecycle(t *testing.T) {
	ctx := t.Context()
	log := slog.New(slog.DiscardHandler)
	actor := &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: uuid.New()}
	projectID := uuid.NewString()
	projects := privtest.NewFakeStore()
	projects.SeedProject(actor.OrgID, "legacy", models.RestoreProject(projectID, "Legacy", "secret-manager", true, true))
	rows := accesstest.NewFakePrivileges()
	privileges := accessservice.NewPrivileges(accessservice.PrivilegesDeps{Privileges: rows,
		Runner: pgtx.NewInMemoryRunner(accessservice.PrivilegeStores{Privileges: rows}, rows.Snapshot)})
	permission := fixturePermission{}
	svc := service.New(ctx, log, &service.Deps{Store: projects, Reader: privileges, Writer: privileges, Permission: permission, Memberships: permission, Plan: permission})
	mux := chi.NewRouter()
	spec := route.NewSpec()
	r := route.NewRouter(mux, &route.Hooks{
		Auth: func(_ route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), actor)))
				})
			}
		},
		WriteError: httpx.NewErrorWriter(log).Write,
	}, spec)
	const prefix = "/api/v1/additional-privilege/identity"
	r.Route(prefix, New(svc).Register)
	paths := spec.Document()["paths"]
	require.Contains(t, paths, prefix+"/{privilegeSlug}")
	require.Contains(t, paths, prefix+"/temporary")
	call := func(method, path, body string, status int) string {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, method, prefix+path, strings.NewReader(body))
		if body != "" {
			req.Header.Set("Content-Type", "application/json")
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		require.Equal(t, status, w.Code, w.Body.String())
		return w.Body.String()
	}
	target := `"projectSlug":"legacy","identityId":"` + actor.ActorID.String() + `"`
	query := "?projectSlug=legacy&identityId=" + actor.ActorID.String()
	require.JSONEq(t, `{"privileges":[]}`, call(http.MethodGet, "/"+query, "", 200))
	call(http.MethodPost, "/permanent", "{"+target+"}", 401)
	call(http.MethodPatch, "/", `{`+target+`,"privilegeSlug":"permanent"}`, 422)
	permanent := call(http.MethodPost, "/permanent", `{`+target+`,"slug":" permanent ","permissions":[{"action":"read","subject":"secrets"}]}`, 200)
	require.Contains(t, permanent, `"slug":"permanent"`)
	require.Contains(t, permanent, `"projectMembershipId":"`+projectID+`"`)
	require.NotContains(t, permanent, `"identityId"`)
	require.NotContains(t, permanent, `"projectId"`)
	require.NotContains(t, permanent, `"dynamic-secrets"`)
	require.Contains(t, permanent, `"action":["read","readValue"]`)
	require.Contains(t, permanent, `"temporaryAccessStartTime":null`)

	specific := `"privilegePermission":{"actions":["read"],"subject":"secrets","conditions":{"environment":"dev"}}`
	permanentWithSpecific := `{` + target + `,"slug":"bad","privilegePermission":{"actions":["read"],"subject":"secrets"}}`
	call(http.MethodPost, "/permanent", permanentWithSpecific, 422)
	temporary := call(http.MethodPost, "/temporary", `{`+target+`,"slug":"temporary","permissions":[],`+specific+`,"temporaryMode":"relative","temporaryRange":"1h","temporaryAccessStartTime":"2030-01-01T00:00:00Z"}`, 200)
	require.Contains(t, temporary, `"temporaryAccessEndTime":"2030-01-01T01:00:00.000Z"`)
	require.Contains(t, temporary, `"environment":"dev"`)

	named := `{` + target + `,"privilegeSlug":"permanent"`
	updated := call(http.MethodPatch, "/", named+`,"privilegeDetails":{"slug":"ignored","permissions":[]}}`, 200)
	require.Contains(t, updated, `"slug":"permanent"`)
	require.Contains(t, updated, `"permissions":[]`)
	require.JSONEq(t, updated, call(http.MethodGet, "/permanent"+query, "", 200))
	call(http.MethodDelete, "/", named+"}", 200)
	call(http.MethodGet, "/permanent"+query, "", 404)
}
