package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/handler"
	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/service"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/route"
)

type allowAll struct{ denied map[service.Action]bool }

func (p allowAll) Assert(_ context.Context, _ *auth.Identity, action service.Action, subject service.Subject) error {
	if p.denied[action] {
		return errutil.Forbidden("You are not allowed to %s on %s", action, subject).WithName("PermissionDenied")
	}
	return nil
}

type everyFeature struct{}

func (everyFeature) HasFeature(context.Context, string, licensemodels.PlanFeature) bool { return true }
func (everyFeature) ResourceLimits(context.Context, string) licensemodels.ResourceLimits {
	return licensemodels.NoResourceLimits()
}

type noUsage struct{}

func (noUsage) ListForPool(context.Context, string) (*models.PoolConnectedResources, error) {
	return &models.PoolConnectedResources{}, nil
}
func (noUsage) ListIacProjectsForPool(context.Context, string) ([]models.ConnectedIacProject, error) {
	return nil, nil
}
func (noUsage) CountForPools(context.Context, []string) (map[string]int, error) {
	return map[string]int{}, nil
}

type noReviewers struct{}

func (noReviewers) ListThroughPool(context.Context, string) ([]service.KubernetesReviewer, error) {
	return nil, nil
}
func (noReviewers) ListThroughGateway(context.Context, string) ([]service.KubernetesReviewer, error) {
	return nil, nil
}

type recordedAudit struct{ events []audit.Event }

func (a *recordedAudit) Record(_ context.Context, _ *auth.Identity, in *audit.RecordInput) {
	a.events = append(a.events, in.Event)
}

type routeGuards struct {
	limit route.RateLimit
	modes []auth.AuthMode
}

type poolHarness struct {
	api    http.Handler
	fake   *gatewaytest.Fake
	audit  *recordedAudit
	spec   *route.Spec
	guards map[string]*routeGuards
	orgID  string
	denied map[service.Action]bool
	// actor signs requests in when set; a fresh user of the org otherwise.
	actor *auth.Identity
}

func buildPools(t *testing.T) *poolHarness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := &poolHarness{
		fake: gatewaytest.NewFake(), audit: &recordedAudit{}, spec: route.NewSpec(),
		guards: map[string]*routeGuards{}, denied: map[service.Action]bool{},
	}
	h.orgID = h.fake.AddOrg("acme", "")
	svc := service.NewPoolService(t.Context(), logger, &service.PoolDeps{
		Pools: h.fake.Pools(), Gateways: h.fake.Gateways(), Usage: noUsage{},
		Permission: allowAll{denied: h.denied}, License: everyFeature{}, Reviewers: noReviewers{},
	})

	router := h.router(logger)
	router.Route("/api/v1/gateway-pools", handler.NewPoolHandler(svc, h.audit).Register)
	return h
}

// router builds a typed router whose hooks record each route's guards and sign every request in
// as a user of the harness org.
func (h *poolHarness) router(logger *slog.Logger) *route.Router {
	guardsOf := func(r *http.Request) *routeGuards {
		key := r.Method + " " + chi.RouteContext(r.Context()).RoutePattern()
		if h.guards[key] == nil {
			h.guards[key] = &routeGuards{}
		}
		return h.guards[key]
	}
	errs := httpx.NewErrorWriter(logger)
	mux := chi.NewRouter()
	router := route.NewRouter(mux, &route.Hooks{
		WriteError: errs.Write,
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
					identity := h.actor
					if identity == nil {
						identity = &auth.Identity{
							AuthMode: auth.AuthModeJWT, Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.MustParse(h.orgID),
						}
					}
					next.ServeHTTP(w, r.WithContext(auth.WithIdentity(r.Context(), identity)))
				})
			}
		},
	}, h.spec)
	h.api = mux
	return router
}

func (h *poolHarness) do(t *testing.T, method, path, body string) (int, map[string]any, []any) {
	t.Helper()
	req := httptest.NewRequest(method, path, strings.NewReader(body))
	if body != "" {
		req.Header.Set("Content-Type", "application/json")
	}
	rec := httptest.NewRecorder()
	h.api.ServeHTTP(rec, req)
	var object map[string]any
	var list []any
	if strings.HasPrefix(strings.TrimSpace(rec.Body.String()), "[") {
		if err := json.Unmarshal(rec.Body.Bytes(), &list); err != nil {
			t.Fatalf("decode %s: %v", rec.Body.String(), err)
		}
	} else if err := json.Unmarshal(rec.Body.Bytes(), &object); err != nil {
		t.Fatalf("decode %s: %v", rec.Body.String(), err)
	}
	return rec.Code, object, list
}

func (h *poolHarness) seedGateway(t *testing.T, name string) string {
	t.Helper()
	identityID := h.fake.AddIdentity(name)
	gateway, err := models.NewGateway(models.NewGatewayInput{OrgID: h.orgID, Name: name, IdentityID: &identityID}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	saved, err := h.fake.Gateways().Insert(t.Context(), gateway)
	if err != nil {
		t.Fatal(err)
	}
	return saved.ID()
}

func keysOf(object map[string]any) map[string]bool {
	keys := map[string]bool{}
	for key := range object {
		keys[key] = true
	}
	return keys
}

func assertKeys(t *testing.T, object map[string]any, want ...string) {
	t.Helper()
	wanted := map[string]bool{}
	for _, key := range want {
		wanted[key] = true
	}
	if got := keysOf(object); !reflect.DeepEqual(got, wanted) {
		t.Fatalf("keys = %v, want %v", got, wanted)
	}
}

func TestPoolRoutes_Lifecycle(t *testing.T) {
	h := buildPools(t)
	gatewayID := h.seedGateway(t, "gw-1")

	status, pool, _ := h.do(t, http.MethodPost, "/api/v1/gateway-pools/", `{"name":"pool-a"}`)
	if status != http.StatusOK {
		t.Fatalf("create status = %d (%v)", status, pool)
	}
	assertKeys(t, pool, "id", "orgId", "name", "createdAt", "updatedAt")
	poolID := pool["id"].(string)
	base := "/api/v1/gateway-pools/" + poolID

	status, membership, _ := h.do(t, http.MethodPost, base+"/memberships", `{"gatewayId":"`+gatewayID+`"}`)
	if status != http.StatusOK {
		t.Fatalf("add member status = %d (%v)", status, membership)
	}
	assertKeys(t, membership, "id", "gatewayPoolId", "gatewayId", "createdAt")

	status, _, list := h.do(t, http.MethodGet, "/api/v1/gateway-pools/", "")
	if status != http.StatusOK || len(list) != 1 {
		t.Fatalf("list = %d %v", status, list)
	}
	item := list[0].(map[string]any)
	assertKeys(t, item, "id", "orgId", "name", "createdAt", "updatedAt",
		"memberCount", "healthyMemberCount", "memberGatewayIds", "connectedResourcesCount")
	if item["memberCount"] != float64(1) || !reflect.DeepEqual(item["memberGatewayIds"], []any{gatewayID}) {
		t.Fatalf("list item = %v", item)
	}

	status, detail, _ := h.do(t, http.MethodGet, base, "")
	if status != http.StatusOK {
		t.Fatalf("get status = %d", status)
	}
	members := detail["gateways"].([]any)
	if len(members) != 1 {
		t.Fatalf("gateways = %v", members)
	}
	assertKeys(t, members[0].(map[string]any), "id", "name", "relayId", "heartbeat", "heartbeatTTL", "directAddress", "directHeartbeat")

	status, resources, _ := h.do(t, http.MethodGet, base+"/resources", "")
	if status != http.StatusOK {
		t.Fatalf("resources status = %d", status)
	}
	for _, key := range []string{"kubernetesAuths", "pkiDiscoveryConfigs", "appConnections", "dynamicSecrets", "iacProjects"} {
		if list, ok := resources[key].([]any); !ok || len(list) != 0 {
			t.Fatalf("resources[%s] = %#v, want []", key, resources[key])
		}
	}

	if status, renamed, _ := h.do(t, http.MethodPatch, base, `{"name":"pool-b"}`); status != http.StatusOK || renamed["name"] != "pool-b" {
		t.Fatalf("rename = %d %v", status, renamed)
	}
	if status, removed, _ := h.do(t, http.MethodDelete, base+"/memberships/"+gatewayID, ""); status != http.StatusOK || removed["gatewayId"] != gatewayID {
		t.Fatalf("remove member = %d %v", status, removed)
	}
	if status, deleted, _ := h.do(t, http.MethodDelete, base, ""); status != http.StatusOK || deleted["name"] != "pool-b" {
		t.Fatalf("delete = %d %v", status, deleted)
	}

	wantEvents := []audit.Event{
		{Type: audit.EventTypeGatewayPoolCreate, Metadata: audit.GatewayPoolCreateEventMetadata{PoolID: poolID, Name: "pool-a"}},
		{Type: audit.EventTypeGatewayPoolAddMember, Metadata: audit.GatewayPoolAddMemberEventMetadata{PoolID: poolID, PoolName: "pool-a", GatewayID: gatewayID, GatewayName: "gw-1"}},
		{Type: audit.EventTypeGatewayPoolUpdate, Metadata: audit.GatewayPoolUpdateEventMetadata{PoolID: poolID, Name: "pool-b"}},
		{Type: audit.EventTypeGatewayPoolRemoveMember, Metadata: audit.GatewayPoolRemoveMemberEventMetadata{PoolID: poolID, PoolName: "pool-b", GatewayID: gatewayID, GatewayName: "gw-1"}},
		{Type: audit.EventTypeGatewayPoolDelete, Metadata: audit.GatewayPoolDeleteEventMetadata{PoolID: poolID, Name: "pool-b"}},
	}
	if !reflect.DeepEqual(h.audit.events, wantEvents) {
		t.Fatalf("audit events =\n%+v\nwant\n%+v", h.audit.events, wantEvents)
	}
}

func TestPoolRoutes_Guards(t *testing.T) {
	h := buildPools(t)
	poolID, gatewayID := uuid.NewString(), uuid.NewString()
	write := []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken}
	read := []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth}
	cases := []struct {
		method, path, pattern, body, operationID string
		limit                                    route.RateLimit
		modes                                    []auth.AuthMode
	}{
		{http.MethodPost, "/", "/", `{"name":"p"}`, "createGatewayPool", route.WriteLimit, write},
		{http.MethodGet, "/", "/", "", "listGatewayPools", route.ReadLimit, read},
		{http.MethodGet, "/" + poolID, "/{poolId}", "", "getGatewayPoolById", route.ReadLimit, read},
		{http.MethodPatch, "/" + poolID, "/{poolId}", `{}`, "updateGatewayPool", route.WriteLimit, write},
		{http.MethodDelete, "/" + poolID, "/{poolId}", "", "deleteGatewayPool", route.WriteLimit, write},
		{http.MethodPost, "/" + poolID + "/memberships", "/{poolId}/memberships", `{"gatewayId":"` + gatewayID + `"}`, "addGatewayToPool", route.WriteLimit, write},
		{http.MethodDelete, "/" + poolID + "/memberships/" + gatewayID, "/{poolId}/memberships/{gatewayId}", "", "removeGatewayFromPool", route.WriteLimit, write},
		{http.MethodGet, "/" + poolID + "/resources", "/{poolId}/resources", "", "getGatewayPoolConnectedResources", route.ReadLimit, read},
	}
	document, err := json.Marshal(h.spec.Document())
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		t.Run(tc.operationID, func(t *testing.T) {
			h.do(t, tc.method, "/api/v1/gateway-pools"+tc.path, tc.body)
			guards := h.guards[tc.method+" /api/v1/gateway-pools"+strings.TrimSuffix(tc.pattern, "/")]
			if guards == nil {
				t.Fatalf("route not reached; have %v", h.guards)
			}
			if guards.limit != tc.limit || !reflect.DeepEqual(guards.modes, tc.modes) {
				t.Fatalf("guards = %+v", guards)
			}
			if strings.Contains(string(document), `"operationId":"`+tc.operationID+`"`) {
				t.Fatalf("%s has no `hide: false` in TS, so it must stay out of the published spec", tc.operationID)
			}
		})
	}
}

func TestPoolRoutes_Rejections(t *testing.T) {
	assertError := func(t *testing.T, status int, body map[string]any, wantStatus int, wantName string) {
		t.Helper()
		if status != wantStatus || body["error"] != wantName {
			t.Fatalf("got %d %v, want %d %s", status, body, wantStatus, wantName)
		}
	}

	t.Run("a name that is not a slug is a validation failure and creates nothing", func(t *testing.T) {
		h := buildPools(t)
		for _, name := range []string{"", "Pool A", "pool_a", strings.Repeat("a", 33)} {
			status, body, _ := h.do(t, http.MethodPost, "/api/v1/gateway-pools/", `{"name":"`+name+`"}`)
			assertError(t, status, body, http.StatusUnprocessableEntity, "ValidationFailure")
		}
		if _, _, list := h.do(t, http.MethodGet, "/api/v1/gateway-pools/", ""); len(list) != 0 || len(h.audit.events) != 0 {
			t.Fatalf("state changed: %v %v", list, h.audit.events)
		}
	})

	t.Run("a pool id that is not a UUID is a validation failure", func(t *testing.T) {
		h := buildPools(t)
		status, body, _ := h.do(t, http.MethodGet, "/api/v1/gateway-pools/not-a-uuid", "")
		assertError(t, status, body, http.StatusUnprocessableEntity, "ValidationFailure")
	})

	t.Run("an unknown pool is a 404 and records no audit event", func(t *testing.T) {
		h := buildPools(t)
		poolID := uuid.NewString()
		status, body, _ := h.do(t, http.MethodDelete, "/api/v1/gateway-pools/"+poolID, "")
		assertError(t, status, body, http.StatusNotFound, "NotFound")
		if body["message"] != "Gateway pool with ID "+poolID+" not found" || len(h.audit.events) != 0 {
			t.Fatalf("body = %v, events = %v", body, h.audit.events)
		}
	})

	t.Run("a denied actor gets a 403 and nothing is created or audited", func(t *testing.T) {
		h := buildPools(t)
		h.denied[service.ActionCreateGatewayPools] = true
		status, body, _ := h.do(t, http.MethodPost, "/api/v1/gateway-pools/", `{"name":"pool-a"}`)
		assertError(t, status, body, http.StatusForbidden, "PermissionDenied")
		if _, _, list := h.do(t, http.MethodGet, "/api/v1/gateway-pools/", ""); len(list) != 0 || len(h.audit.events) != 0 {
			t.Fatalf("state changed: %v %v", list, h.audit.events)
		}
	})
}
