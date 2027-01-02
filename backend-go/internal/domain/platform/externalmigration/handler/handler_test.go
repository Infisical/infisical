package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"testing"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/externalmigration/handler"
	"github.com/infisical/api/internal/domain/platform/externalmigration/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type adminRoles struct{ admin bool }

func (a adminRoles) IsOrgAdmin(context.Context, *auth.Identity) (bool, error) { return a.admin, nil }

func serve(t *testing.T, admin bool, orgID uuid.UUID, method, path string) *httptest.ResponseRecorder {
	t.Helper()
	mux := chi.NewRouter()
	r := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(slog.New(slog.DiscardHandler)).Write,
		Auth: func(route.AuthSpec) func(http.Handler) http.Handler {
			return func(h http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, req *http.Request) {
					h.ServeHTTP(w, req.WithContext(auth.WithIdentity(req.Context(), &auth.Identity{OrgID: orgID})))
				})
			}
		},
	}, nil)
	r.Route("/api/v3/external-migration", handler.New(service.New(&service.Deps{OrgRoles: adminRoles{admin}})).Register)
	rec := httptest.NewRecorder()
	mux.ServeHTTP(rec, httptest.NewRequestWithContext(t.Context(), method, path, http.NoBody))
	return rec
}

func TestCustomMigrationEnabled(t *testing.T) {
	custom := uuid.MustParse("68c57ab3-cea5-41fc-ae38-e156b10c14d2")
	cases := []struct {
		name     string
		admin    bool
		org      uuid.UUID
		provider string
		status   int
		body     string
	}{
		{"custom org", true, custom, "vault", http.StatusOK, `{"enabled":true}`},
		{"other org", true, uuid.New(), "vault", http.StatusOK, `{"enabled":false}`},
		{"not admin", false, custom, "vault", http.StatusForbidden, "Only admins can check custom migration status"},
		{"unsupported provider", true, custom, "doppler", http.StatusBadRequest, "Invalid provider. Vault is the only supported provider for custom migrations."},
		{"unknown provider", true, custom, "aws", http.StatusUnprocessableEntity, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			rec := serve(t, tc.admin, tc.org, http.MethodGet, "/api/v3/external-migration/custom-migration-enabled/"+tc.provider)
			if rec.Code != tc.status {
				t.Fatalf("status %d, want %d: %s", rec.Code, tc.status, rec.Body)
			}
			if tc.status == http.StatusOK && rec.Body.String() != tc.body+"\n" && rec.Body.String() != tc.body {
				t.Fatalf("body %s, want %s", rec.Body, tc.body)
			}
			if tc.status != http.StatusOK && tc.body != "" {
				var e struct{ Message string }
				_ = json.Unmarshal(rec.Body.Bytes(), &e)
				if e.Message != tc.body {
					t.Fatalf("message %q, want %q", e.Message, tc.body)
				}
			}
		})
	}
}

func TestUnportedRoutesRefuseWith501(t *testing.T) {
	rec := serve(t, true, uuid.New(), http.MethodPost, "/api/v3/external-migration/vault")
	if rec.Code != http.StatusNotImplemented {
		t.Fatalf("status %d, want 501", rec.Code)
	}
}
