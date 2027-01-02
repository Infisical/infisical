package handler_test

import (
	"context"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/domain/platform/orginvite/handler"
	"github.com/infisical/api/internal/domain/platform/orginvite/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type invitations struct {
	calls int
	audit audit.EventType
}

func (s *invitations) Invite(context.Context, *auth.Identity, []string, string, []string, bool) (*models.Result, error) {
	s.calls++
	links := []models.Link{{Email: "a@example.org", URL: "https://example.org/signupinvite"}}
	return &models.Result{Links: &links}, nil
}
func (*invitations) Resend(context.Context, *auth.Identity, string) (*models.Link, error) {
	return nil, nil
}
func (*invitations) Verify(_ context.Context, email, org, code string) (organizationName, signupToken string, err error) {
	if code != "valid" {
		return "", "", errutil.BadRequest("Invalid token")
	}
	return org, email, nil
}
func (*invitations) Check(context.Context, string, string) error { return nil }
func (s *invitations) Record(_ context.Context, _ *auth.Identity, in *audit.RecordInput) {
	s.audit = in.Event.Type
}
func TestInvitationRoutes(t *testing.T) {
	mux := chi.NewRouter()
	writer := httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write
	f := &invitations{}
	rt := route.NewRouter(mux, &route.Hooks{WriteError: writer, Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
		require.Equal(t, route.Auth(auth.AuthModeJWT), spec)
		return func(next http.Handler) http.Handler {
			return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.Header.Get("Authorization") == "" {
					writer(w, r, errutil.Unauthorized("Token missing"))
					return
				}
				next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), &auth.Identity{Actor: auth.ActorTypeUser})))
			})
		}
	}}, nil)
	rt.Route("/api/v1/invite-org", handler.New(f, f, f).Register)
	request := func(path, body string, authorized bool) *httptest.ResponseRecorder {
		q := httptest.NewRequestWithContext(t.Context(), http.MethodPost, "/api/v1/invite-org"+path, strings.NewReader(body))
		q.Header.Set("Content-Type", "application/json")
		if authorized {
			q.Header.Set("Authorization", "Bearer test")
		}
		w := httptest.NewRecorder()
		mux.ServeHTTP(w, q)
		return w
	}
	require.Equal(t, 401, request("/signup", "{}", false).Code)
	require.Equal(t, 401, request("/signup-resend", "{}", false).Code)
	require.Equal(t, 422, request("/signup", `{"inviteeEmails":["bad"],"organizationId":"unused"}`, true).Code)
	require.Zero(t, f.calls)
	w := request("/signup", `{"inviteeEmails":[" A@example.org ","a@example.org"],"organizationId":"unused"}`, true)
	require.Equal(t, 200, w.Code, w.Body.String())
	require.JSONEq(t, `{"message":"Send an invite link to a@example.org","completeInviteLinks":[{"email":"a@example.org","link":"https://example.org/signupinvite"}]}`, w.Body.String())
	require.Equal(t, audit.EventTypeInviteOrgMembers, f.audit)
	w = request("/signup-resend", `{"membershipId":"id"}`, true)
	require.Equal(t, 200, w.Code)
	require.JSONEq(t, `{}`, w.Body.String())
	require.Equal(t, 422, request("/verify", `{"email":"A@example.org","organizationId":"org","code":"valid"}`, false).Code)
	require.Equal(t, 400, request("/verify", `{"email":"a@example.org","organizationId":"org","code":"bad"}`, false).Code)
	w = request("/verify", `{"email":" a@example.org ","organizationId":" Test Org ","code":" valid "}`, false)
	require.Equal(t, 200, w.Code, w.Body.String())
	require.JSONEq(t, `{"message":"Successfully verified email","organizationName":"Test Org","token":"a@example.org"}`, w.Body.String())
}
