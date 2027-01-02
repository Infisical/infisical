package handler_test

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/orgmembership/handler"
	"github.com/infisical/api/internal/domain/platform/orgmembership/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type groups struct {
	row    models.GroupLink
	audit  audit.EventType
	filter models.GroupMembershipFilter
}

func (s *groups) ListGroupMemberships(_ context.Context, _ *auth.Identity, filter models.GroupMembershipFilter) ([]models.GroupMembership, int, error) {
	s.filter = filter
	return nil, 0, nil
}
func (s *groups) GetGroupMembership(context.Context, *auth.Identity, uuid.UUID) (*models.GroupMembership, error) {
	return nil, errutil.NotFound("Group membership not found")
}

func (s *groups) UnlinkGroup(_ context.Context, _ *auth.Identity, id uuid.UUID) (*models.GroupLink, string, error) {
	if id != s.row.GroupID {
		return nil, "", errutil.NotFound("Group not found")
	}
	return &s.row, "Group", nil
}
func (s *groups) Record(_ context.Context, _ *auth.Identity, in *audit.RecordInput) {
	s.audit = in.Event.Type
}
func TestGroupUnlinkRoute(t *testing.T) {
	mux := chi.NewRouter()
	writer := httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write
	f := &groups{row: models.GroupLink{ID: uuid.New(), GroupID: uuid.New(), OrgID: uuid.New()}}
	rt := route.NewRouter(mux, &route.Hooks{WriteError: writer, Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
		require.Contains(t, []route.AuthSpec{
			route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
			route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		}, spec)
		return func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") == "" {
					writer(w, r, errutil.Unauthorized("Token missing"))
					return
				}
				next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), &auth.Identity{OrgID: f.row.OrgID})))
			})
		}
	}}, nil)
	rt.Route("/api/v1/organizations", handler.New(f, f, f).Register)
	request := func(id string, authorized bool) *httptest.ResponseRecorder {
		q := httptest.NewRequestWithContext(t.Context(), http.MethodDelete, "/api/v1/organizations/memberships/groups/"+id, nil)
		if authorized {
			q.Header.Set("Authorization", "Bearer test")
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, q)
		return w
	}
	require.Equal(t, 401, request(f.row.GroupID.String(), false).Code)
	require.Equal(t, 422, request("not-a-uuid", true).Code)
	require.Equal(t, 404, request(uuid.New().String(), true).Code)
	require.Empty(t, f.audit)
	w := request(f.row.GroupID.String(), true)
	require.Equal(t, 200, w.Code, w.Body.String())
	require.Contains(t, w.Body.String(), `"groupMembership":`)
	require.Contains(t, w.Body.String(), `"groupId":"`+f.row.GroupID.String()+`"`)
	require.Equal(t, audit.EventTypeUnlinkGroupFromSubOrg, f.audit)

	get := func(path string) *httptest.ResponseRecorder {
		q := httptest.NewRequestWithContext(t.Context(), http.MethodGet, path, nil)
		q.Header.Set("Authorization", "Bearer test")
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, q)
		return w
	}
	w = get("/api/v1/organizations/memberships/groups?roles=a,b&roles=c&orderBy=slug&orderDirection=desc&search=x")
	require.Equal(t, 200, w.Code, w.Body.String())
	require.JSONEq(t, `{"groupMemberships":[],"totalCount":0}`, w.Body.String())
	require.Equal(t, models.GroupMembershipFilter{Search: "x", Roles: []string{"a,b", "c"}, OrderBy: models.OrderBySlug, Descending: true, Limit: 100}, f.filter)
	require.Equal(t, 422, get("/api/v1/organizations/memberships/groups?limit=0").Code)
	require.Equal(t, 422, get("/api/v1/organizations/memberships/groups?orderBy=created").Code)
	require.Equal(t, 422, get("/api/v1/organizations/memberships/groups/not-a-uuid").Code)
	require.Equal(t, 404, get("/api/v1/organizations/memberships/groups/"+uuid.New().String()).Code)
}
