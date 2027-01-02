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

	"github.com/infisical/api/internal/domain/platform/billing/handler"
	"github.com/infisical/api/internal/domain/platform/billing/service"
	billingtest "github.com/infisical/api/internal/domain/platform/billing/testing"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type recordedTelemetry struct{ events []string }

func (r *recordedTelemetry) Record(_ context.Context, event, _ string, _ map[string]any) {
	r.events = append(r.events, event)
}

type billingServer struct {
	mux           *chi.Mux
	licenseServer *billingtest.FakeLicenseServer
	plans         *billingtest.FakePlans
	memberOrg     string
	telemetry     *recordedTelemetry
}

// newServer mounts the billing routes for a caller who is a member of memberOrg only. The auth
// hook admits the caller only when the route declares the caller's auth mode, as the real one does.
func newServer(t *testing.T, caller *auth.Identity) *billingServer {
	t.Helper()
	s := &billingServer{licenseServer: billingtest.NewFakeLicenseServer(), plans: &billingtest.FakePlans{}, memberOrg: uuid.NewString(), telemetry: &recordedTelemetry{}}
	if caller != nil {
		caller.OrgID = uuid.MustParse(s.memberOrg)
		caller.RootOrgID = caller.OrgID
	}
	plan, err := licensemodels.RestorePlan(map[string]any{"slug": "pro"})
	if err != nil {
		t.Fatalf("RestorePlan: %v", err)
	}
	s.plans.Plans = map[string]*licensemodels.Plan{s.memberOrg: plan}
	svc := service.New(t.Context(), slog.New(slog.DiscardHandler), &service.Deps{
		Permissions:   &billingtest.FakePermissions{Actions: map[string][]service.BillingAction{s.memberOrg: {service.BillingRead}}},
		LicenseServer: s.licenseServer, Plans: s.plans,
		Usage:  &billingtest.FakeMetering{FakeUsage: billingtest.FakeUsage{}},
		Orgs:   billingtest.FakeOrgs{s.memberOrg: "Acme"},
		Config: service.Config{IsCloud: true, SiteURL: "https://app.infisical.com"},
		Now:    time.Now,
	})

	s.mux = chi.NewRouter()
	errors := httpx.NewErrorWriter(slog.New(slog.DiscardHandler))
	router := route.NewRouter(s.mux, &route.Hooks{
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
	router.Route("/api/v1/organizations", handler.New(svc, s.telemetry).Register)
	return s
}

type billingRoute struct{ method, pattern string }

func (s *billingServer) routes(t *testing.T) []billingRoute {
	t.Helper()
	var routes []billingRoute
	err := chi.Walk(s.mux, func(method, pattern string, _ http.Handler, _ ...func(http.Handler) http.Handler) error {
		routes = append(routes, billingRoute{method, pattern})
		return nil
	})
	if err != nil || len(routes) == 0 {
		t.Fatalf("walk routes: %d routes, %v", len(routes), err)
	}
	return routes
}

type errorBody struct {
	StatusCode int    `json:"statusCode"`
	Error      string `json:"error"`
	Message    string `json:"message"`
}

// call sends the route a body that passes shape validation, so the answer comes from auth and
// permission checks.
func (s *billingServer) call(t *testing.T, rt billingRoute, orgID string) (int, errorBody) {
	t.Helper()
	path := strings.ReplaceAll(rt.pattern, "{organizationId}", orgID)
	path = strings.ReplaceAll(path, "{dimensionKey}", "identities")
	var body *strings.Reader
	if rt.method == http.MethodGet {
		body = strings.NewReader("")
	} else {
		body = strings.NewReader(`{"productId":"secrets-manager","plan":"pro","addProductId":"secrets-manager",
			"expectedPlanVersionId":"7b0b5b5e-7e0c-4f4e-9d0a-3f1f0a4b8c11",
			"changes":[{"productId":"secrets-manager","dimensionKey":"identities","quantity":5}]}`)
	}
	req := httptest.NewRequestWithContext(t.Context(), rt.method, path, body)
	req.Header.Set("Content-Type", "application/json")
	recorder := httptest.NewRecorder()
	s.mux.ServeHTTP(recorder, req)

	var got errorBody
	if recorder.Code >= 400 {
		if err := json.Unmarshal(recorder.Body.Bytes(), &got); err != nil {
			t.Fatalf("%s %s: body %s: %v", rt.method, path, recorder.Body, err)
		}
	}
	return recorder.Code, got
}

func (s *billingServer) assertUntouched(t *testing.T, rt billingRoute) {
	t.Helper()
	if calls := s.licenseServer.Calls(); len(calls) != 0 {
		t.Errorf("%s %s: the License Server was called: %+v", rt.method, rt.pattern, calls)
	}
	if refreshes := s.plans.Refreshes(); len(refreshes) != 0 {
		t.Errorf("%s %s: the plan was refreshed: %+v", rt.method, rt.pattern, refreshes)
	}
	if len(s.telemetry.events) != 0 {
		t.Errorf("%s %s: analytics events were recorded: %v", rt.method, rt.pattern, s.telemetry.events)
	}
}

func TestBillingRoutes_RefuseACallerWithoutCredentials(t *testing.T) {
	s := newServer(t, nil)
	for _, rt := range s.routes(t) {
		status, body := s.call(t, rt, s.memberOrg)
		if want := (errorBody{401, "UnauthorizedError", "Token missing"}); status != 401 || body != want {
			t.Errorf("%s %s: status %d, body %+v; want %+v", rt.method, rt.pattern, status, body, want)
		}
		s.assertUntouched(t, rt)
	}
}

func TestBillingRoutes_OnlyThePlanRouteAcceptsAMachineIdentity(t *testing.T) {
	s := newServer(t, &auth.Identity{AuthMode: auth.AuthModeIdentityAccessToken, Actor: auth.ActorTypeIdentity})
	for _, rt := range s.routes(t) {
		status, _ := s.call(t, rt, s.memberOrg)
		isPlanRoute := rt.method == http.MethodGet && strings.HasSuffix(rt.pattern, "/{organizationId}/plan")
		if accepted := status != http.StatusUnauthorized; accepted != isPlanRoute {
			t.Errorf("%s %s: status %d for a machine identity", rt.method, rt.pattern, status)
		}
	}
}

func TestBillingRoutes_RefuseAnOrgTheCallerIsNotAMemberOf(t *testing.T) {
	s := newServer(t, &auth.Identity{AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, ActorID: uuid.New()})
	otherOrg := uuid.NewString()
	for _, rt := range s.routes(t) {
		status, body := s.call(t, rt, otherOrg)
		want := errorBody{403, "ForbiddenError", "You are not a member of this organization with ID " + otherOrg + "."}
		if status != 403 || body != want {
			t.Errorf("%s %s: status %d, body %+v; want %+v", rt.method, rt.pattern, status, body, want)
		}
		s.assertUntouched(t, rt)
	}
}

func TestBillingRoutes_RefuseAChangeFromAMemberWhoMayOnlyReadBilling(t *testing.T) {
	s := newServer(t, &auth.Identity{AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, ActorID: uuid.New()})
	changes := 0
	for _, rt := range s.routes(t) {
		// Refetching the plan changes nothing a member with read access could not already see.
		if rt.method == http.MethodGet || strings.HasSuffix(rt.pattern, "/overview/refresh") {
			continue
		}
		changes++
		status, body := s.call(t, rt, s.memberOrg)
		if status != 403 || body.Error != "PermissionDenied" {
			t.Errorf("%s %s: status %d, body %+v; want 403 PermissionDenied", rt.method, rt.pattern, status, body)
		}
		s.assertUntouched(t, rt)
	}
	if changes == 0 {
		t.Fatal("no billing route changes anything")
	}
}
