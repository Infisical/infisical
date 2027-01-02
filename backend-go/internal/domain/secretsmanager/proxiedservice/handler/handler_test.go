package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"slices"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/handler"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/models"
	"github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/service"
	proxiedservicetest "github.com/infisical/api/internal/domain/secretsmanager/proxiedservice/testing"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const serviceID = "11111111-1111-4111-8111-111111111111"

// permissive answers every question the service asks another domain with yes.
type permissive struct{}

func (permissive) HasFeature(context.Context, string, licensemodels.PlanFeature) bool { return true }
func (permissive) ProjectAbility(context.Context, *auth.Identity, string) (service.Ability, error) {
	return permissive{}, nil
}
func (permissive) Can(service.Action, string, string) bool                  { return true }
func (permissive) Assert(service.Action, string, string) error              { return nil }
func (permissive) CanLease(string, string, *service.DynamicSecret) bool     { return true }
func (permissive) AssertLease(string, string, *service.DynamicSecret) error { return nil }
func (permissive) Slug(context.Context, string) (string, bool, error)       { return "my-project", true, nil }
func (permissive) PathOf(context.Context, string, string) (string, bool, error) {
	return "/", true, nil
}
func (permissive) FindByPath(context.Context, string, string, string) (string, bool, error) {
	return "folder-1", true, nil
}
func (permissive) Unreadable(context.Context, *auth.Identity, service.SecretQuery) ([]string, []string, error) {
	return nil, nil, nil
}
func (permissive) FindByNames(context.Context, string, []string) ([]service.DynamicSecret, error) {
	return []service.DynamicSecret{{Name: "gh", Provider: "github"}}, nil
}
func (permissive) SetItemWithExpiryNX(context.Context, string, time.Duration, string) (bool, error) {
	return true, nil
}

type recordedAudit struct{ events []*audit.RecordInput }

func (a *recordedAudit) Record(_ context.Context, _ *auth.Identity, in *audit.RecordInput) {
	a.events = append(a.events, in)
}

type guards struct {
	limit route.RateLimit
	modes []auth.AuthMode
}

type harness struct {
	api    http.Handler
	store  *proxiedservicetest.FakeStore
	audit  *recordedAudit
	spec   *route.Spec
	guards map[string]*guards
}

func build(t *testing.T) *harness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := &harness{store: proxiedservicetest.NewFakeStore(), audit: &recordedAudit{}, spec: route.NewSpec(), guards: map[string]*guards{}}
	prefix := "Bearer"
	h.store.Seed(models.ServiceRecord{
		ID: serviceID, Name: "stripe", HostPattern: "api.stripe.com", IsEnabled: true,
		FolderID: "folder-1", ProjectID: "project-1", EnvironmentSlug: "dev",
	}, []models.Credential{{SecretKey: "STRIPE_KEY", Role: models.RoleHeaderRewrite, HeaderName: "Authorization", HeaderPrefix: &prefix}})
	svc := service.New(t.Context(), logger, &service.Deps{
		Store: h.store,
		Tx: pgtx.NewInMemoryRunner(service.Stores{Services: h.store}, func() func() {
			services, credentials := h.store.Snapshot()
			return func() { h.store.Restore(services, credentials) }
		}),
		Permission: permissive{}, License: permissive{}, Folders: permissive{}, Projects: permissive{},
		Secrets: permissive{}, DynamicSecrets: permissive{}, UsageDebounce: permissive{},
	})
	guardsOf := func(r *http.Request) *guards {
		key := r.Method + " " + chi.RouteContext(r.Context()).RoutePattern()
		if h.guards[key] == nil {
			h.guards[key] = &guards{}
		}
		return h.guards[key]
	}
	mux := chi.NewRouter()
	router := route.NewRouter(mux, &route.Hooks{
		WriteError: httpx.NewErrorWriter(logger).Write,
		RateLimit: func(limit route.RateLimit) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					guardsOf(r).limit = limit
					next.ServeHTTP(w, r)
				})
			}
		},
		Auth: func(spec route.AuthSpec) func(http.Handler) http.Handler {
			return func(next http.Handler) http.Handler {
				return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					guardsOf(r).modes = spec.Modes
					identity := &auth.Identity{AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), identity)))
				})
			}
		},
	}, h.spec)
	router.Route("/api/v1/proxied-services", handler.New(svc, h.audit).Register)
	h.api = mux
	return h
}

func (h *harness) do(t *testing.T, method, path, body string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.api.ServeHTTP(rec, req)
	var decoded map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &decoded); err != nil {
		t.Fatalf("decode %s: %v", rec.Body.String(), err)
	}
	return rec.Code, decoded
}

func keys(m map[string]any) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}

var (
	serviceKeys    = []string{"createdAt", "folderId", "hostPattern", "id", "isEnabled", "lastUsedAt", "name", "updatedAt"}
	credentialKeys = []string{
		"dynamicSecretField", "dynamicSecretName", "headerName", "headerPrefix", "headerPurpose", "id",
		"placeholderKey", "placeholderValue", "role", "secretKey", "serviceId", "substitutionSurfaces",
	}
)

func withKeys(base []string, extra ...string) []string {
	out := append(slices.Clone(base), extra...)
	sort.Strings(out)
	return out
}

func TestRoutes_GuardsAndOperationIDs(t *testing.T) {
	h := build(t)
	folder := "?projectId=project-1&environment=dev"
	modes := []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth}
	cases := []struct {
		method, pattern, path, body, operationID string
		limit                                    route.RateLimit
		status                                   int
	}{
		{http.MethodGet, "/", folder, "", "listProxiedServices", route.ReadLimit, 200},
		{http.MethodGet, "/slug/{name}", "/slug/stripe" + folder, "", "getProxiedServiceByName", route.ReadLimit, 200},
		{http.MethodGet, "/{serviceId}", "/" + serviceID, "", "getProxiedServiceById", route.ReadLimit, 200},
		{http.MethodPatch, "/{serviceId}", "/" + serviceID, `{"isEnabled":false}`, "updateProxiedService", route.WriteLimit, 200},
		{http.MethodPost, "/{serviceId}/report-usage", "/" + serviceID + "/report-usage", "", "reportProxiedServiceUsage", route.WriteLimit, 200},
		{http.MethodDelete, "/{serviceId}", "/" + serviceID, "", "deleteProxiedService", route.WriteLimit, 200},
		{http.MethodPost, "/", "", `{"projectId":"project-1","environment":"dev","name":"new","hostPattern":"api.example.com","credentials":[{"secretKey":"K","role":"header-rewrite","headerName":"Authorization"}]}`,
			"createProxiedService", route.WriteLimit, 400},
	}
	for _, tc := range cases {
		t.Run(tc.operationID, func(t *testing.T) {
			status, body := h.do(t, tc.method, "/api/v1/proxied-services"+tc.path, tc.body)
			if status != tc.status {
				t.Fatalf("status = %d, want %d: %v", status, tc.status, body)
			}
			got := h.guards[tc.method+" /api/v1/proxied-services"+strings.TrimSuffix(tc.pattern, "/")]
			if got == nil || got.limit != tc.limit || !reflect.DeepEqual(got.modes, modes) {
				t.Fatalf("guards = %+v of %v", got, keysOf(h.guards))
			}
		})
	}
	document, err := json.Marshal(h.spec.Document())
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		// report-usage is hidden in TS (schema.hide).
		hidden := tc.operationID == "reportProxiedServiceUsage"
		if strings.Contains(string(document), `"operationId":"`+tc.operationID+`"`) == hidden {
			t.Errorf("operationId %s: documented = %t", tc.operationID, !hidden)
		}
	}
}

func TestCreate_ValidatesThenRefuses(t *testing.T) {
	h := build(t)
	status, body := h.do(t, http.MethodPost, "/api/v1/proxied-services",
		`{"projectId":"project-1","environment":"dev","name":"Not A Slug","hostPattern":"https://x","credentials":[]}`)
	if status != 422 || body["error"] != "ValidationFailure" {
		t.Fatalf("invalid body = %d %v", status, body)
	}
	status, body = h.do(t, http.MethodPost, "/api/v1/proxied-services",
		`{"projectId":"project-1","environment":"dev","name":"new","hostPattern":"api.example.com","credentials":[{"secretKey":"K","role":"header-rewrite","headerName":"Authorization"}]}`)
	if status != 400 || body["error"] != "BadRequest" || !strings.HasPrefix(body["message"].(string), "Proxied services can no longer be created.") {
		t.Fatalf("valid body = %d %v", status, body)
	}
	if services, _ := h.store.Snapshot(); len(services) != 1 {
		t.Fatalf("create stored a service: %+v", services)
	}
}

func TestReadShapes(t *testing.T) {
	h := build(t)
	status, body := h.do(t, http.MethodGet, "/api/v1/proxied-services?projectId=project-1&environment=dev", "")
	if status != 200 || body["projectSlug"] != "my-project" {
		t.Fatalf("list = %d %v", status, body)
	}
	listed := body["services"].([]any)[0].(map[string]any)
	if got := keys(listed); !reflect.DeepEqual(got, withKeys(serviceKeys, "canProxy", "credentials")) {
		t.Fatalf("list item keys = %v", got)
	}
	if listed["lastUsedAt"] != nil || listed["canProxy"] != true {
		t.Fatalf("list item = %v", listed)
	}
	credential := listed["credentials"].([]any)[0].(map[string]any)
	if got := keys(credential); !reflect.DeepEqual(got, credentialKeys) {
		t.Fatalf("static credential keys = %v", got)
	}
	if credential["secretKey"] != "STRIPE_KEY" || credential["headerPrefix"] != "Bearer" || credential["dynamicSecretName"] != nil || credential["substitutionSurfaces"] != nil {
		t.Fatalf("credential = %v", credential)
	}

	status, body = h.do(t, http.MethodGet, "/api/v1/proxied-services/not-a-uuid", "")
	if status != 422 {
		t.Fatalf("bad id = %d %v", status, body)
	}
	status, body = h.do(t, http.MethodGet, "/api/v1/proxied-services", "")
	if status != 422 {
		t.Fatalf("list without a folder = %d %v", status, body)
	}
}

func TestUpdate(t *testing.T) {
	h := build(t)
	status, body := h.do(t, http.MethodPatch, "/api/v1/proxied-services/"+serviceID,
		`{"credentials":[{"dynamicSecretName":"gh","dynamicSecretField":"TOKEN","role":"credential-substitution","placeholderKey":"GH_TOKEN","placeholderValue":"__gh__","substitutionSurfaces":["header","body"]}],"name":" stripe-live "}`)
	if status != 200 {
		t.Fatalf("update = %d %v", status, body)
	}
	updated := body["service"].(map[string]any)
	if got := keys(updated); !reflect.DeepEqual(got, withKeys(serviceKeys, "credentials")) {
		t.Fatalf("updated keys = %v", got)
	}
	credential := updated["credentials"].([]any)[0].(map[string]any)
	if got := keys(credential); !reflect.DeepEqual(got, credentialKeys) {
		t.Fatalf("credential keys = %v", got)
	}
	if updated["name"] != "stripe-live" || credential["secretKey"] != nil || !reflect.DeepEqual(credential["substitutionSurfaces"], []any{"header", "body"}) {
		t.Fatalf("updated = %v", updated)
	}
	if len(h.audit.events) != 1 {
		t.Fatalf("audit events = %d", len(h.audit.events))
	}
	event := h.audit.events[0]
	want := audit.UpdateProxiedServiceEventMetadata{
		ProxiedServiceID: serviceID, Name: "stripe-live", HostPattern: "api.stripe.com",
		UpdatedFields: []string{"name", "credentials"}, SecretKeys: []string{}, DynamicSecretNames: []string{"gh"},
		Environment: "dev", SecretPath: "/",
	}
	if event.ProjectID != "project-1" || event.Event.Type != audit.EventTypeUpdateProxiedService || !reflect.DeepEqual(event.Event.Metadata, want) {
		t.Fatalf("audit = %+v", event)
	}

	rejections := []struct{ name, body, message string }{
		{"name not a slug", `{"name":"Not A Slug"}`, "name field can only contain lowercase letters, numbers, and hyphens"},
		{"host with a scheme", `{"hostPattern":"https://api.stripe.com"}`, ""},
		{"no credentials", `{"credentials":[]}`, "At least one credential is required"},
		{"unknown role", `{"credentials":[{"secretKey":"K","role":"nope"}]}`, "Invalid enum value."},
		{"credential without a source", `{"credentials":[{"role":"header-rewrite","headerName":"Authorization"}]}`, ""},
	}
	for _, tc := range rejections {
		t.Run(tc.name, func(t *testing.T) {
			servicesBefore, credentialsBefore := h.store.Snapshot()
			status, body := h.do(t, http.MethodPatch, "/api/v1/proxied-services/"+serviceID, tc.body)
			if status != 422 || body["error"] != "ValidationFailure" {
				t.Fatalf("status = %d %v", status, body)
			}
			if raw, _ := json.Marshal(body["message"]); !strings.Contains(string(raw), tc.message) {
				t.Fatalf("issues = %s, want %q", raw, tc.message)
			}
			services, credentials := h.store.Snapshot()
			if !reflect.DeepEqual(services, servicesBefore) || !reflect.DeepEqual(credentials, credentialsBefore) {
				t.Fatal("a rejected update changed the store")
			}
			if len(h.audit.events) != 1 {
				t.Fatal("a rejected update was audited")
			}
		})
	}
}

func TestReportUsageAndDelete(t *testing.T) {
	h := build(t)
	status, body := h.do(t, http.MethodPost, "/api/v1/proxied-services/"+serviceID+"/report-usage", "")
	if status != 200 || !reflect.DeepEqual(body, map[string]any{"success": true}) {
		t.Fatalf("report usage = %d %v", status, body)
	}
	status, body = h.do(t, http.MethodDelete, "/api/v1/proxied-services/"+serviceID, "")
	if status != 200 {
		t.Fatalf("delete = %d %v", status, body)
	}
	deleted := body["service"].(map[string]any)
	if got := keys(deleted); !reflect.DeepEqual(got, serviceKeys) || deleted["lastUsedAt"] == nil {
		t.Fatalf("deleted = %v", deleted)
	}
	want := audit.DeleteProxiedServiceEventMetadata{ProxiedServiceID: serviceID, Name: "stripe", Environment: "dev", SecretPath: "/"}
	if len(h.audit.events) != 1 || h.audit.events[0].Event.Type != audit.EventTypeDeleteProxiedService || !reflect.DeepEqual(h.audit.events[0].Event.Metadata, want) {
		t.Fatalf("audit = %+v", h.audit.events)
	}
	status, body = h.do(t, http.MethodDelete, "/api/v1/proxied-services/"+serviceID, "")
	if status != 404 || body["error"] != "NotFound" {
		t.Fatalf("second delete = %d %v", status, body)
	}
}

func keysOf(m map[string]*guards) []string {
	out := make([]string, 0, len(m))
	for k := range m {
		out = append(out, k)
	}
	sort.Strings(out)
	return out
}
