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
	row   models.GroupLink
	audit audit.EventType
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
		require.Equal(t, route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken), spec)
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
	rt.Route("/api/v1/organizations", handler.New(f, f).Register)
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
}
