package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/handler"
	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/service"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type gatewayUsage struct {
	counts         map[string]int
	appConnections []models.ConnectedAppConnection
}

func (u *gatewayUsage) ListForGateway(context.Context, string) (*models.ConnectedResources, error) {
	return &models.ConnectedResources{
		DynamicSecrets: []models.ConnectedDynamicSecret{{ID: "d", Name: "ds", Type: "sql-database", FolderID: "f", ProjectID: "p", ProjectName: "proj", EnvironmentSlug: "dev"}},
		PamAccounts:    []models.ConnectedPamAccount{{ID: "a", Name: "acct", AccountType: "postgres"}},
	}, nil
}
func (u *gatewayUsage) ListAppConnectionsForGateway(context.Context, string) ([]models.ConnectedAppConnection, error) {
	return u.appConnections, nil
}
func (u *gatewayUsage) ListIacProjectsForGateway(context.Context, string) ([]models.ConnectedIacProject, error) {
	return nil, nil
}
func (u *gatewayUsage) CountForGateways(context.Context, []string) (map[string]int, error) {
	return u.counts, nil
}

type tokenAuthMethod struct{}

func (tokenAuthMethod) Find(context.Context, *models.Gateway, pgtx.ReadFrom) (*service.AuthMethod, error) {
	return &service.AuthMethod{View: map[string]any{"method": "token"}, CanRevoke: true}, nil
}

type recordedLoad map[string]int

func (l recordedLoad) RecordReportedLoad(_ context.Context, gatewayID string, activeChannels int) error {
	l[gatewayID] = activeChannels
	return nil
}

type fixedReleases []models.CLIRelease

func (r fixedReleases) List(context.Context) []models.CLIRelease { return r }

type gatewayHarness struct {
	*poolHarness
	usage *gatewayUsage
	load  recordedLoad
}

func buildGateways(t *testing.T) *gatewayHarness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := &gatewayHarness{
		poolHarness: &poolHarness{
			fake: gatewaytest.NewFake(), audit: &recordedAudit{}, spec: route.NewSpec(),
			guards: map[string]*routeGuards{}, denied: map[service.Action]bool{},
		},
		usage: &gatewayUsage{}, load: recordedLoad{},
	}
	h.orgID = h.fake.AddOrg("acme", "")
	svc := service.NewGatewayService(t.Context(), logger, &service.GatewayDeps{
		Gateways: h.fake.Gateways(), Usage: h.usage, Permission: allowAll{denied: h.denied},
		Reviewers: noReviewers{}, AuthMethods: tokenAuthMethod{}, Load: h.load,
	})
	releases := fixedReleases{{Version: "9.0.0", PublishedAt: time.Now()}}
	h.router(logger).Route("/api/v2/gateways", handler.NewGatewayV2Handler(svc, releases, h.audit).Register)
	return h
}

var gatewayKeys = []string{
	"id", "identityId", "relayId", "name", "createdAt", "updatedAt", "heartbeat", "directAddress",
	"directHeartbeat", "heartbeatTTL", "capabilities", "cliVersion", "cliVersionReportedAt",
}

func TestGatewayV2Routes_Contract(t *testing.T) {
	h := buildGateways(t)
	id := h.seedGateway(t, "gw-1")
	// Refused before the agent routes reach the CA, probe and KMS dependencies the service tests cover.
	h.denied[service.ActionCreateGateways] = true
	agent := []auth.AuthMode{auth.AuthModeIdentityAccessToken, auth.AuthModeGatewayAccessToken}
	read := []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth}

	cases := []struct {
		method, path, pattern, operationID, body string
		limit                                    route.RateLimit
		modes                                    []auth.AuthMode
		status                                   int
	}{
		{http.MethodPost, "/", "/", "registerGateway", `{"name":"gw"}`, route.WriteLimit, agent, 422},
		{http.MethodPost, "/metrics", "/metrics", "gatewayMetricsReport", `{"activeChannels":1}`, ratelimit.GatewayMetricsReportLimit, agent, 403},
		{http.MethodPost, "/heartbeat", "/heartbeat", "gatewayHeartbeat", "", route.WriteLimit, agent, 403},
		{http.MethodGet, "/", "/", "listGateways", "", route.ReadLimit, read, 200},
		{http.MethodGet, "/pam-session-key", "/pam-session-key", "getGatewayPamSessionKey", "", route.ReadLimit, agent, 403},
		{http.MethodPost, "/" + id + "/heartbeat", "/{id}/heartbeat", "triggerGatewayHeartbeat", "", route.WriteLimit, []auth.AuthMode{auth.AuthModeJWT}, 400},
		{http.MethodGet, "/" + id + "/resources", "/{id}/resources", "getGatewayConnectedResources", "", route.ReadLimit, read, 200},
		{http.MethodDelete, "/" + id, "/{id}", "deleteGateway", "", route.WriteLimit, []auth.AuthMode{auth.AuthModeIdentityAccessToken, auth.AuthModeJWT}, 200},
	}
	document, err := json.Marshal(h.spec.Document())
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		t.Run(tc.operationID, func(t *testing.T) {
			status, body, _ := h.do(t, tc.method, "/api/v2/gateways"+tc.path, tc.body)
			if status != tc.status {
				t.Fatalf("status = %d, want %d (%v)", status, tc.status, body)
			}
			pattern := "/api/v2/gateways" + tc.pattern
			if tc.pattern == "/" {
				pattern = "/api/v2/gateways"
			}
			guards := h.guards[tc.method+" "+pattern]
			if guards == nil {
				t.Fatalf("route not reached; have %v", h.guards)
			}
			if guards.limit != tc.limit || !reflect.DeepEqual(guards.modes, tc.modes) {
				t.Fatalf("guards = %+v, want %s %v", guards, tc.limit, tc.modes)
			}
			if strings.Contains(string(document), `"operationId":"`+tc.operationID+`"`) {
				t.Fatalf("%s has no `hide: false` in TS, so it must stay out of the published spec", tc.operationID)
			}
		})
	}
}

func TestGatewayV2Routes_ListDeleteResources(t *testing.T) {
	h := buildGateways(t)
	id := h.seedGateway(t, "gw-1")
	h.usage.counts = map[string]int{id: 4}

	status, _, list := h.do(t, http.MethodGet, "/api/v2/gateways/", "")
	if status != 200 || len(list) != 1 {
		t.Fatalf("list = %d %v", status, list)
	}
	item := list[0].(map[string]any)
	assertKeys(t, item, append([]string{"identity", "connectedResourcesCount", "recommendedCliVersion"}, gatewayKeys...)...)
	if item["connectedResourcesCount"] != float64(4) || item["recommendedCliVersion"] != nil {
		t.Fatalf("item = %v", item)
	}
	if identity := item["identity"].(map[string]any); identity["name"] != "gw-1" || identity["id"] != item["identityId"] {
		t.Fatalf("identity = %v", identity)
	}

	status, resources, _ := h.do(t, http.MethodGet, "/api/v2/gateways/"+id+"/resources", "")
	if status != 200 {
		t.Fatalf("resources = %d %v", status, resources)
	}
	assertKeys(t, resources, "appConnections", "dynamicSecrets", "kubernetesAuths", "pkiDiscoveryConfigs", "pamAccounts", "pamAccountTemplates", "iacProjects")
	assertKeys(t, resources["dynamicSecrets"].([]any)[0].(map[string]any), "id", "name", "folderId", "projectId", "projectName", "environmentSlug")
	assertKeys(t, resources["pamAccounts"].([]any)[0].(map[string]any), "id", "name", "accountType", "folderName")
	if empty, ok := resources["iacProjects"].([]any); !ok || len(empty) != 0 {
		t.Fatalf("iacProjects = %v", resources["iacProjects"])
	}

	status, body, _ := h.do(t, http.MethodGet, "/api/v2/gateways/not-a-uuid/resources", "")
	if status != 422 || body["error"] != "ValidationFailure" {
		t.Fatalf("bad id = %d %v", status, body)
	}

	h.usage.appConnections = []models.ConnectedAppConnection{{Name: "pg"}}
	status, body, _ = h.do(t, http.MethodDelete, "/api/v2/gateways/"+id, "")
	if status != 400 || body["error"] != "BadRequest" || len(h.audit.events) != 0 {
		t.Fatalf("guarded delete = %d %v, events %v", status, body, h.audit.events)
	}
	if left, _ := h.fake.Gateways().ListByOrg(t.Context(), h.orgID); len(left) != 1 {
		t.Fatalf("gateway was deleted")
	}

	h.usage.appConnections = nil
	status, deleted, _ := h.do(t, http.MethodDelete, "/api/v2/gateways/"+id, "")
	if status != 200 {
		t.Fatalf("delete = %d %v", status, deleted)
	}
	assertKeys(t, deleted, gatewayKeys...)
	want := []audit.Event{{Type: audit.EventTypeGatewayDelete, Metadata: audit.GatewayDeleteEventMetadata{GatewayID: id, Name: "gw-1"}}}
	if !reflect.DeepEqual(h.audit.events, want) {
		t.Fatalf("events = %+v", h.audit.events)
	}

	status, body, _ = h.do(t, http.MethodDelete, "/api/v2/gateways/"+id, "")
	if status != 404 || body["message"] != "Gateway "+id+" not found" {
		t.Fatalf("second delete = %d %v", status, body)
	}
}

func TestGatewayV2Routes_Metrics(t *testing.T) {
	h := buildGateways(t)
	id := h.seedGateway(t, "gw-1")
	h.actor = &auth.Identity{
		AuthMode: auth.AuthModeGatewayAccessToken, Actor: auth.ActorTypeGateway, ActorID: uuid.MustParse(id), OrgID: uuid.MustParse(h.orgID),
	}

	status, body, _ := h.do(t, http.MethodPost, "/api/v2/gateways/metrics", `{"activeChannels":0}`)
	if status != 200 || body["gatewayId"] != id || body["activeChannels"] != float64(0) {
		t.Fatalf("report = %d %v", status, body)
	}
	if count, ok := h.load[id]; !ok || count != 0 {
		t.Fatalf("load = %v", h.load)
	}

	for _, bad := range []string{`{}`, `{"activeChannels":-1}`, `{"activeChannels":1000001}`} {
		delete(h.load, id)
		status, body, _ := h.do(t, http.MethodPost, "/api/v2/gateways/metrics", bad)
		if status != 422 || body["error"] != "ValidationFailure" || len(h.load) != 0 {
			t.Fatalf("%s = %d %v, load %v", bad, status, body, h.load)
		}
	}
}
