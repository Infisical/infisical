package handler_test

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
	"github.com/infisical/api/internal/domain/platform/folderaccess/handler"
	"github.com/infisical/api/internal/domain/platform/folderaccess/models"
	"github.com/infisical/api/internal/domain/platform/folderaccess/service"
	folderaccesstest "github.com/infisical/api/internal/domain/platform/folderaccess/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/permission/casl"
)

type fixture struct {
	user uuid.UUID
}

func (f fixture) FolderRules(context.Context, *auth.Identity, string) (*casl.Ability, error) {
	return casl.MustAbility([]casl.Rule{{Action: casl.StringList{"manage"}, Subject: casl.StringList{"all"}}}), nil
}
func (f fixture) ProjectRules(ctx context.Context, a *auth.Identity, p string) (*casl.Ability, error) {
	return f.FolderRules(ctx, a, p)
}
func (fixture) FolderRBAC(context.Context, uuid.UUID) bool { return true }
func (fixture) FolderTarget(context.Context, uuid.UUID, string, access.Actor) (bool, bool, error) {
	return true, false, nil
}
func (fixture) Page(context.Context, uuid.UUID, string, access.ActorKind, int, int, string) ([]models.Member, int, error) {
	return nil, 0, nil
}
func (f fixture) UserFromMembership(context.Context, uuid.UUID, string) (uuid.UUID, error) {
	return f.user, nil
}
func (fixture) GroupName(context.Context, uuid.UUID) (string, error) { return "Group", nil }
func (fixture) FolderActorGrants(context.Context, uuid.UUID, string, access.Actor) (access.ActorGrants, error) {
	return access.RestoreActorGrants([]access.HeldMembership{access.RestoreHeldMembership(access.HeldMembershipRecord{})}, nil, nil, ""), nil
}
func (fixture) GrantRules(access.Grant) ([]casl.Rule, error)          { return nil, nil }
func (fixture) IsSecretManager(context.Context, string) (bool, error) { return true, nil }
func (fixture) ProjectPrivileges(context.Context, string, access.Actor) ([]*access.Privilege, error) {
	return nil, nil
}

func TestFolderAccessAndAuditRoutes(t *testing.T) {
	ctx := t.Context()
	log := slog.New(slog.DiscardHandler)
	actor := &auth.Identity{OrgID: uuid.New(), ActorID: uuid.New(), Actor: auth.ActorTypeUser}
	const id = "project"
	f := folderaccesstest.NewFake(id, models.Folder{ID: uuid.New(), Environment: "dev", Path: "/nested"})
	deps := fixture{user: uuid.New()}
	svc := service.New(ctx, log, &service.Deps{Store: f, Tx: f, Permission: deps, Plan: deps, Targets: deps, Roster: deps, AuditAccess: deps, AuditData: deps, MemberRoles: deps})
	mux := chi.NewRouter()
	spec := route.NewSpec()
	r := route.NewRouter(mux, &route.Hooks{Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
		return func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), actor)))
			})
		}
	}, WriteError: httpx.NewErrorWriter(log).Write}, spec)
	const base = "/api/v1/projects"
	r.Route(base, handler.New(svc).Register)
	call := func(method, path, body string, status int) string {
		t.Helper()
		req := httptest.NewRequestWithContext(ctx, method, base+"/"+id+path, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, req)
		require.Equal(t, status, w.Code, w.Body.String())
		return w.Body.String()
	}
	identity := uuid.NewString()
	for _, entry := range []struct{ prefix, roster, actors, who, auditPath string }{
		{"/users/" + deps.user.String(), "/secret-folder-access/users", "users", "userId", "/memberships/" + uuid.NewString() + "/permissions/audit"},
		{"/memberships/identities/" + identity, "/memberships/secret-folder-access/identities", "identities", "identityId", "/memberships/identities/" + identity + "/permissions/audit"},
	} {
		path := entry.prefix + "/secret-folder-access"
		require.JSONEq(t, `{"folderAccess":[]}`, call(http.MethodGet, path, "", 200))
		require.Contains(t, call(http.MethodGet, entry.roster+"?environmentSlug=dev&secretPath=%2Fnested", "", 200), `"`+entry.actors+`":[]`)
		require.JSONEq(t, `{"sources":[]}`, call(http.MethodGet, entry.auditPath, "", 200))
		call(http.MethodPost, path, `{"environmentSlug":"dev","secretPath":" ","permission":"read"}`, 422)
		require.Contains(t, call(http.MethodPost, path, `{"environmentSlug":" dev ","secretPath":"nested/","permission":"read"}`, 200), `"`+entry.who+`":`)
		call(http.MethodPatch, path, `{"environmentSlug":"dev","secretPath":"/nested"}`, 422)
		require.Contains(t, call(http.MethodGet, path, "", 200), `"permission":"read"`)
		require.Contains(t, call(http.MethodGet, entry.auditPath, "", 200), `"type":"additional_privilege"`)
		require.JSONEq(t, `{"sources":[]}`, call(http.MethodGet, entry.auditPath+"?includeFolderPermissions=false", "", 200))
		require.Contains(t, call(http.MethodPatch, path, `{"environmentSlug":"dev","secretPath":"/nested","permission":"manage"}`, 200), `"permission":"manage"`)
		call(http.MethodDelete, path, `{"environmentSlug":"dev","secretPath":"/nested"}`, 200)
		call(http.MethodDelete, path, `{"environmentSlug":"dev","secretPath":"/nested"}`, 404)
		require.JSONEq(t, `{"folderAccess":[]}`, call(http.MethodGet, path, "", 200))
	}
}
