package handler_test

import (
	"context"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"slices"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/orgstats/handler"
	"github.com/infisical/api/internal/domain/platform/orgstats/service"
	orgstatstest "github.com/infisical/api/internal/domain/platform/orgstats/testing"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type countingKeyStore struct{ writes int }

func (k *countingKeyStore) GetItem(context.Context, string) (string, error) { return "", nil }
func (k *countingKeyStore) SetItemWithExpiry(context.Context, string, time.Duration, string) error {
	k.writes++
	return nil
}

// productStats calls the route as caller; the auth hook admits the caller only when the route
// declares the caller's auth mode, as the real one does.
func productStats(t *testing.T, store *orgstatstest.FakeStore, keys *countingKeyStore, caller *auth.Identity) *httptest.ResponseRecorder {
	t.Helper()
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{Store: store, KeyStore: keys})
	mux := chi.NewRouter()
	errors := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
	router := route.NewRouter(mux, &route.Hooks{
		WriteError: errors.Write,
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					if caller == nil || !slices.Contains(spec.Modes, caller.AuthMode) {
						errors.Write(w, r, errutil.Unauthorized("Token missing"))
						return
					}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), caller)))
				})
			}
		},
	}, nil)
	router.Route("/api/v1/organizations", handler.New(svc).Register)

	recorder := httptest.NewRecorder()
	mux.ServeHTTP(recorder, httptest.NewRequestWithContext(t.Context(), http.MethodGet, "/api/v1/organizations/product-stats", nil))
	return recorder
}

func TestProductStats_MemberGetsEveryProductSection(t *testing.T) {
	recorder := productStats(t, orgstatstest.NewFakeStore(), &countingKeyStore{}, &auth.Identity{AuthMode: auth.AuthModeJWT, OrgID: uuid.New()})

	var sections map[string]map[string]int
	if err := json.Unmarshal(recorder.Body.Bytes(), &sections); err != nil || recorder.Code != http.StatusOK {
		t.Fatalf("status %d, body %s", recorder.Code, recorder.Body)
	}
	for section, fields := range map[string][]string{
		"secretManager":      {"secretsCount", "environmentsCount", "projectsCount"},
		"certificateManager": {"certificatesCount", "certificateAuthoritiesCount", "signersCount"},
		"kms":                {"keysCount", "clientsCount", "projectsCount"},
		"secretScanning":     {"dataSourcesCount", "resourcesCount", "findingsCount", "projectsCount"},
		"pam":                {"accountsCount", "accountTemplatesCount", "foldersCount"},
		"agentVault":         {"servicesCount", "skillsCount", "projectsCount"},
	} {
		for _, field := range fields {
			if _, present := sections[section][field]; !present {
				t.Errorf("%s.%s is missing", section, field)
			}
		}
		if len(sections[section]) != len(fields) {
			t.Errorf("%s = %v, want exactly %v", section, sections[section], fields)
		}
	}
	if len(sections) != 6 {
		t.Errorf("sections = %d, want 6", len(sections))
	}
}

func TestProductStats_RefusesCallersTheRouteDoesNotAccept(t *testing.T) {
	callers := map[string]*auth.Identity{
		"no credentials":   nil,
		"machine identity": {AuthMode: auth.AuthModeIdentityAccessToken, OrgID: uuid.New()},
		"service token":    {AuthMode: auth.AuthModeServiceToken, OrgID: uuid.New()},
	}
	for name, caller := range callers {
		t.Run(name, func(t *testing.T) {
			keys := &countingKeyStore{}
			recorder := productStats(t, orgstatstest.NewFakeStore(), keys, caller)

			var body struct {
				StatusCode int    `json:"statusCode"`
				Error      string `json:"error"`
				Message    string `json:"message"`
			}
			if err := json.Unmarshal(recorder.Body.Bytes(), &body); err != nil {
				t.Fatalf("body %s: %v", recorder.Body, err)
			}
			if recorder.Code != 401 || body.StatusCode != 401 || body.Error != "UnauthorizedError" {
				t.Errorf("status %d, body %+v; want 401 UnauthorizedError", recorder.Code, body)
			}
			if keys.writes != 0 {
				t.Errorf("the findings cache was written %d times", keys.writes)
			}
		})
	}
}
