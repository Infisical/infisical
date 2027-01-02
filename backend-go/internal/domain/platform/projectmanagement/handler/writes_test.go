package handler_test

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/projectmanagement/handler"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	projectsservice "github.com/infisical/api/internal/domain/platform/projects/service"
	projectstest "github.com/infisical/api/internal/domain/platform/projects/testing"
	"github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type writeHarness struct{ events []auditlog.Event }

func (h *writeHarness) Record(_ context.Context, _ *auth.Identity, in *auditlog.RecordInput) {
	h.events = append(h.events, in.Event)
}
func (*writeHarness) CanCreate(context.Context, *auth.Identity) (bool, error) { return true, nil }
func (h *writeHarness) ProjectRules(context.Context, *auth.Identity, string) (service.ProjectRules, error) {
	return h, nil
}
func (*writeHarness) Assert(string, string, map[string]any) error { return nil }
func (*writeHarness) HasRole(string) bool                         { return false }
func (*writeHarness) HasBuiltInAdmin() bool                       { return false }

func TestProjectWriteRoutes(t *testing.T) {
	h := &writeHarness{}
	fake := projectstest.NewFakeStore()
	actor := &auth.Identity{OrgID: uuid.New(), Actor: auth.ActorTypeUser}
	p, err := fake.Insert(t.Context(), models.New(models.NewInput{OrgID: actor.OrgID, Name: "Before", Type: models.TypeSecretManager}, time.Now()))
	require.NoError(t, err)
	core := projectsservice.New(t.Context(), slog.Default(), &projectsservice.Deps{Store: fake})
	svc := service.New(t.Context(), slog.Default(), &service.Deps{Projects: core, Writes: &service.WriteDeps{Updates: core, Permission: h}})
	mux := chi.NewRouter()
	spec := route.NewSpec()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(slog.Default()).Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
				})
			}
		},
	}, spec)
	r.Route("/api/v1/projects", handler.New(svc, h).Register)
	patch := func(id, body string) *httptest.ResponseRecorder {
		req := httptest.NewRequest(http.MethodPatch, "/api/v1/projects/"+id, strings.NewReader(body))
		req.Header.Set("Content-Type", "application/json")
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, req)
		return res
	}
	res := patch(p.ID(), `{"slug":"bad slug"}`)
	require.Equal(t, http.StatusUnprocessableEntity, res.Code, res.Body.String())
	require.Empty(t, h.events)
	stored, err := fake.FindByID(t.Context(), p.ID())
	require.NoError(t, err)
	require.Equal(t, p.Record(), stored.Record())

	res = patch(uuid.NewString(), `{}`)
	require.Equal(t, http.StatusNotFound, res.Code, res.Body.String())
	res = patch(p.ID(), `{"name":" After "}`)
	require.Equal(t, http.StatusOK, res.Code, res.Body.String())
	require.Contains(t, res.Body.String(), `"name":"After"`)
	require.Len(t, h.events, 1)
	require.Equal(t, auditlog.EventTypeUpdateProject, h.events[0].Type)
}
