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

	acmodels "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/handler"
	"github.com/infisical/api/internal/domain/platform/projectmanagement/service"
	"github.com/infisical/api/internal/domain/platform/projects/models"
	projectsservice "github.com/infisical/api/internal/domain/platform/projects/service"
	projectstest "github.com/infisical/api/internal/domain/platform/projects/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type readHarness struct {
	projectID   string
	rolesDenied bool
	grants      acmodels.ActorGrants
}

func (h *readHarness) PageReachableProjects(context.Context, service.ReachablePage) ([]string, int, error) {
	if h.projectID == "" {
		return nil, 0, nil
	}
	return []string{h.projectID}, 1, nil
}
func (*readHarness) ActiveSubOrgIDs(context.Context, uuid.UUID, uuid.UUID) ([]uuid.UUID, error) {
	return nil, nil
}
func (*readHarness) FindLive(context.Context, []string) (map[string][]service.Environment, error) {
	return nil, nil
}
func (*readHarness) FindDeleted(context.Context, string) ([]service.DeletedEnvironment, error) {
	return nil, nil
}
func (h *readHarness) AssertCreateOrgMember(context.Context, *auth.Identity) error {
	if h.rolesDenied {
		return errutil.Forbidden("You are not allowed to create on member").WithName("PermissionDenied")
	}
	return nil
}
func (*readHarness) ListCustomRoles(context.Context, []string) ([]service.ListedRole, error) {
	return nil, nil
}
func (h *readHarness) ProjectGrants(context.Context, acmodels.Actor, uuid.UUID, string) (acmodels.ActorGrants, error) {
	return h.grants, nil
}
func (*readHarness) FolderGrants(context.Context, acmodels.Actor, string) ([]service.FolderGrant, error) {
	return nil, nil
}

func TestProjectRolesAndPermissionsRoutes(t *testing.T) {
	logger := slog.New(slog.DiscardHandler)
	actor := &auth.Identity{OrgID: uuid.New(), ActorID: uuid.New(), Actor: auth.ActorTypeUser}
	fake := projectstest.NewFakeStore()
	p, err := fake.Insert(t.Context(), models.New(models.NewInput{OrgID: actor.OrgID, Name: "Project", Type: models.TypeSecretManager}, time.Now()))
	require.NoError(t, err)
	h := &readHarness{projectID: p.ID()}
	core := projectsservice.New(t.Context(), logger, &projectsservice.Deps{Store: fake})
	svc := service.New(t.Context(), logger, &service.Deps{Projects: core, Memberships: h, Environments: h, ListingRoles: h, ProjectPermissions: h})
	mux := chi.NewRouter()
	spec := route.NewSpec()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(logger).Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					next.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), actor)))
				})
			}
		},
	}, spec)
	r.Route("/api/v1/projects", handler.New(svc, nil).Register)
	get := func(path string, status int) string {
		t.Helper()
		res := httptest.NewRecorder()
		mux.ServeHTTP(res, httptest.NewRequest(http.MethodGet, "/api/v1/projects"+path, nil))
		require.Equal(t, status, res.Code, res.Body.String())
		return res.Body.String()
	}

	require.NotContains(t, get("", http.StatusOK), `"roles"`)
	body := get("?includeRoles=true", http.StatusOK)
	require.Contains(t, body, `"slug":"no-access","description":"No access to any resources in the project","permissions":[]`)
	require.Contains(t, body, `"totalCount":1`)
	h.projectID = ""
	require.JSONEq(t, `{"projects":[],"totalCount":0}`, get("?includeRoles=true", http.StatusOK))
	h.rolesDenied = true
	require.Contains(t, get("?includeRoles=true", http.StatusForbidden), `"error":"PermissionDenied"`)

	path := "/" + p.ID() + "/permissions"
	require.Contains(t, get(path, http.StatusForbidden), `"error":"ProjectMembershipNotFound"`)
	require.Contains(t, get("/missing/permissions", http.StatusNotFound), `"message":"Project with missing not found"`)
	memberID := uuid.New()
	h.grants = acmodels.RestoreActorGrants([]acmodels.HeldMembership{acmodels.RestoreHeldMembership(acmodels.HeldMembershipRecord{
		ID: memberID, Scope: acmodels.ProjectScope(actor.OrgID, p.ID()),
		Actor:    acmodels.Actor{Kind: acmodels.ActorUser, ID: actor.ActorID},
		IsActive: true, Roles: []acmodels.RoleAssignmentRecord{{Role: "no-access"}},
	})}, nil, nil, "")
	require.JSONEq(t, `{"data":{"memberships":[{"id":"`+memberID.String()+`","actorUserId":"`+actor.ActorID.String()+`","actorGroupId":null,"roles":[{"role":"no-access"}]}],"permissions":[]}}`, get(path, http.StatusOK))
}
