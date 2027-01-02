package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	access "github.com/infisical/api/internal/domain/platform/accesscontrol/models"
	"github.com/infisical/api/internal/domain/platform/organizations/orgpermission"
	"github.com/infisical/api/internal/domain/platform/orgmembers/handler"
	"github.com/infisical/api/internal/domain/platform/orgmembers/models"
	"github.com/infisical/api/internal/domain/platform/orgmembers/service"
	orgmemberstest "github.com/infisical/api/internal/domain/platform/orgmembers/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type adminPermissions struct{}

func (adminPermissions) GetOrgPermission(_ context.Context, _ *auth.Identity, orgID uuid.UUID, _ orgpermission.ActionScope) (*orgpermission.Permission, error) {
	m := access.RestoreHeldMembership(access.HeldMembershipRecord{ID: uuid.New(), IsActive: true, Scope: access.OrgScope(orgID),
		Roles: []access.RoleAssignmentRecord{{Role: "admin"}}})
	return orgpermission.FromGrants(access.RestoreActorGrants([]access.HeldMembership{m}, nil, nil, ""), nil, false, true, time.Now())
}

func serve(t *testing.T, store *orgmemberstest.FakeStore, caller *auth.Identity, method, path string) *httptest.ResponseRecorder {
	t.Helper()
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Store: store, Permissions: adminPermissions{}})
	mux := chi.NewRouter()
	errors := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
	router := route.NewRouter(mux, &route.Hooks{
		WriteError: errors.Write,
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if !slices.Contains(spec.Modes, caller.AuthMode) {
						errors.Write(w, r, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), caller)))
				})
			}
		},
	}, nil)
	router.Route("/api/v2/organizations", handler.New(svc).Register)
	recorder := httptest.NewRecorder()
	mux.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), method, path, strings.NewReader(`{}`)))
	return recorder
}

func TestGetMembershipWireShape(t *testing.T) {
	store := orgmemberstest.NewFakeStore()
	orgID := uuid.New()
	name := "Amy"
	m := models.MemberDetail{Member: models.Member{ID: uuid.New(), OrgID: orgID, Role: "admin", IsActive: true,
		User: models.User{ID: uuid.New(), Username: "amy", FirstName: &name}}}
	store.AddMember(m)
	caller := &auth.Identity{AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: orgID}

	res := serve(t, store, caller, http.MethodGet, "/api/v2/organizations/"+orgID.String()+"/memberships/"+m.ID.String())
	require.Equal(t, http.StatusOK, res.Code, res.Body.String())
	var body struct {
		Membership map[string]any `json:"membership"`
	}
	require.NoError(t, json.Unmarshal(res.Body.Bytes(), &body))
	keys := make([]string, 0, len(body.Membership))
	for k := range body.Membership {
		keys = append(keys, k)
	}
	slices.Sort(keys)
	require.Equal(t, []string{"customRoleSlug", "id", "inviteEmail", "isActive", "lastLoginAuthMethod", "lastLoginTime",
		"metadata", "orgId", "role", "roleId", "status", "user"}, keys)
	require.Equal(t, "accepted", body.Membership["status"])
	require.Equal(t, []any{}, body.Membership["metadata"])
}

func TestListMembershipsRefusesAnotherOrganization(t *testing.T) {
	caller := &auth.Identity{AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, OrgID: uuid.New()}
	res := serve(t, orgmemberstest.NewFakeStore(), caller, http.MethodGet, "/api/v2/organizations/not-a-uuid/memberships")
	require.Equal(t, http.StatusForbidden, res.Code)
}

func TestMembershipWritesAreNotImplemented(t *testing.T) {
	orgID := uuid.New()
	caller := &auth.Identity{AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, OrgID: orgID}
	res := serve(t, orgmemberstest.NewFakeStore(), caller, http.MethodDelete,
		"/api/v2/organizations/"+orgID.String()+"/memberships/"+uuid.NewString())
	require.Equal(t, http.StatusNotImplemented, res.Code)
}

func TestProjectMembershipsRejectsBadQuery(t *testing.T) {
	orgID := uuid.New()
	caller := &auth.Identity{AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, OrgID: orgID}
	res := serve(t, orgmemberstest.NewFakeStore(), caller, http.MethodGet,
		"/api/v2/organizations/"+orgID.String()+"/memberships/"+uuid.NewString()+"/project-memberships?limit=500")
	require.Equal(t, http.StatusUnprocessableEntity, res.Code)
	res = serve(t, orgmemberstest.NewFakeStore(), caller, http.MethodGet,
		"/api/v2/organizations/"+orgID.String()+"/memberships/"+uuid.NewString()+"/project-memberships")
	require.Equal(t, http.StatusNotFound, res.Code)
}
