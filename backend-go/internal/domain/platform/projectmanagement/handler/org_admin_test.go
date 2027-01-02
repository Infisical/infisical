package handler_test

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/handler"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	core "github.com/infisical/api/internal/domain/platform/projects/service"
	projectstest "github.com/infisical/api/internal/domain/platform/projects/testing"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type orgAdminRouteState struct {
	denied   bool
	member   *access.Membership
	notified int
	audits   []*auditlog.RecordInput
}

func (s *orgAdminRouteState) AssertAccessAllProjects(context.Context, *auth.Identity) error {
	if s.denied {
		return errutil.Forbidden("You are not allowed to access-all-projects on organization-admin-console").WithName("PermissionDenied")
	}
	return nil
}
func (*orgAdminRouteState) AssertActiveOrgAccess(context.Context, *auth.Identity) error { return nil }
func (s *orgAdminRouteState) FindMember(context.Context, access.Scope, access.Actor) (*access.Membership, error) {
	return s.member, nil
}
func (s *orgAdminRouteState) Insert(_ context.Context, member *access.Membership) error {
	s.member = member
	return nil
}
func (s *orgAdminRouteState) ReplaceRoles(_ context.Context, _ uuid.UUID, roles []access.RoleInput, now time.Time) error {
	return s.member.ChangeRoles(roles, nil, now)
}
func (s *orgAdminRouteState) NotifyOrgAdminSelfGrant(context.Context, *models.Project, uuid.UUID) error {
	s.notified++
	return nil
}
func (s *orgAdminRouteState) Record(_ context.Context, _ *auth.Identity, rec *auditlog.RecordInput) {
	s.audits = append(s.audits, rec)
}

func TestOrganizationAdminProjectRoutes(t *testing.T) {
	logger := slog.New(slog.DiscardHandler)
	actor := &auth.Identity{AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, OrgID: uuid.New(), ActorID: uuid.New(), Username: "admin"}
	store := projectstest.NewFakeStore()
	projects := core.New(t.Context(), logger, &core.Deps{Store: store})
	p, err := store.Insert(t.Context(), models.New(models.NewInput{OrgID: actor.OrgID, Name: "Project", Type: models.TypeSecretManager}, time.Now()))
	require.NoError(t, err)
	state := &orgAdminRouteState{}
	svc := service.New(t.Context(), logger, &service.Deps{Projects: projects, OrgAdmin: &service.OrgAdminDeps{
		Projects: projects, Permission: state, Memberships: pgtx.NewInMemoryRunner[service.AdminMemberships](state, func() func() {
			before := state.member
			if before != nil {
				before = access.RestoreMembership(before.Record())
			}
			return func() { state.member = before }
		}),
	}})
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(logger).Write,
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					for _, mode := range spec.Modes {
						if mode == actor.AuthMode {
							next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
							return
						}
					}
					httpx.NewErrorWriter(logger).Write(w, req, errutil.Forbidden("unsupported authentication mode"))
				})
			}
		},
	}, route.NewSpec())
	r.Route("/api/v1/organization-admin", func(r *route.Router) { handler.New(svc, state).RegisterOrgAdmin(r, state) })
	send := func(method, path string, status int) string {
		t.Helper()
		resp := httptest.NewRecorder()
		mux.ServeHTTP(resp, httptest.NewRequest(method, "/api/v1/organization-admin/projects"+path, nil))
		require.Equal(t, status, resp.Code, resp.Body.String())
		return resp.Body.String()
	}
	grantPath := "/" + p.ID() + "/grant-admin-access"
	for _, mode := range []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeOAuth, auth.AuthModeIdentityAccessToken} {
		actor.AuthMode = mode
		require.Contains(t, send(http.MethodGet, "", 200), `"count":1`)
		if mode != auth.AuthModeJWT {
			send(http.MethodPost, grantPath, 403)
		}
	}
	require.Nil(t, state.member)
	actor.AuthMode = auth.AuthModeJWT
	require.JSONEq(t, `{"projects":[],"count":0}`, send(http.MethodGet, "?search=absent", 200))
	require.JSONEq(t, `{"reqId":"","statusCode":422,"error":"ValidationFailure","message":[
		{"code":"too_big","maximum":100,"type":"number","inclusive":true,"exact":false,"message":"Number must be less than or equal to 100","path":["limit"]}
	]}`, send(http.MethodGet, "?limit=101", 422))
	require.JSONEq(t, `{"reqId":"","statusCode":422,"error":"ValidationFailure","message":[
		{"code":"invalid_type","expected":"number","received":"nan","message":"Expected number, received nan","path":["offset"]}
	]}`, send(http.MethodGet, "?offset=no", 422))
	require.Contains(t, send(http.MethodGet, "?limit=&offset=0.9", 200), `"count":1`)
	state.denied = true
	send(http.MethodGet, "", 403)
	send(http.MethodPost, grantPath, 403)
	state.denied = false
	send(http.MethodPost, "/missing/grant-admin-access", 404)
	require.Nil(t, state.member)
	require.Empty(t, state.audits)
	require.Zero(t, state.notified)

	body := send(http.MethodPost, grantPath, 200)
	require.Contains(t, body, `"userId":"`+actor.ActorID.String()+`"`)
	require.Contains(t, body, `"projectId":"`+p.ID()+`"`)
	require.NotContains(t, body, `"roles"`)
	require.Equal(t, body, send(http.MethodPost, grantPath, 200))
	require.Equal(t, 1, state.notified)
	require.Len(t, state.audits, 2)
	for _, rec := range state.audits {
		require.Equal(t, p.ID(), rec.ProjectID)
		require.Equal(t, auditlog.EventTypeOrgAdminAccessProject, rec.Event.Type)
		name := p.Name()
		require.Equal(t, auditlog.OrgAdminAccessProjectEventMetadata{
			UserID: actor.ActorID.String(), Username: actor.Username, ProjectID: p.ID(), ProjectName: &name,
		}, rec.Event.Metadata)
	}
}
