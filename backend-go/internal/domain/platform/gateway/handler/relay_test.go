package handler_test

import (
	"context"
	"encoding/json"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/handler"
	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/service"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const relayAuthSecret = "relay-secret"

type relayHosts struct{ refused map[string]bool }

func (h relayHosts) AssertRelayHostValid(_ context.Context, host string) error {
	if h.refused[host] {
		return errutil.BadRequest("Private IP addresses (%s) are not allowed.", host)
	}
	return nil
}

type relayCredentials struct{}

func (relayCredentials) IssueServerCredentials(_ context.Context, host string, _ *string) (*service.RelayServerCredentials, error) {
	return &service.RelayServerCredentials{
		PKI: service.RelayServerPKI{ServerCertificate: "cert for " + host, ServerPrivateKey: "key", ClientCertificateChain: "chain"},
		SSH: service.RelayServerSSH{ServerCertificate: "ssh-cert", ServerPrivateKey: "ssh-key", ClientCAPublicKey: "ssh-ca"},
	}, nil
}

func (relayCredentials) CredentialsForClient(context.Context, service.RelayClientRequest) (*service.RelayClientCredentials, error) {
	return &service.RelayClientCredentials{RelayHost: "relay.example.com"}, nil
}

type relayProbe struct{ err error }

func (p *relayProbe) Probe(context.Context, *service.RelayClientCredentials, time.Duration) error {
	return p.err
}

type relayTokenAuth struct {
	bound map[string]resourceauthmodels.MethodType
}

func (a relayTokenAuth) Find(_ context.Context, relay *models.Relay, _ pgtx.ReadFrom) (*service.AuthMethod, error) {
	method, ok := a.bound[relay.ID()]
	if !ok {
		return nil, nil
	}
	return &service.AuthMethod{View: &resourceauth.AuthMethodView{Method: method}, CanRevoke: true}, nil
}

func (a relayTokenAuth) Bind(_ context.Context, resource resourceauthmodels.ResourceRef, in *resourceauth.BindInput) error {
	a.bound[resource.ID] = in.Method
	return nil
}

type recordedRelayLogins struct{ events []loginEvent }

func (r *recordedRelayLogins) RecordRelayLogin(_ context.Context, orgID, relayID string, event audit.Event, userAgentType audit.UserAgentType) {
	r.events = append(r.events, loginEvent{orgID, relayID, event, userAgentType})
}

type relayHarness struct {
	*poolHarness
	hosts  relayHosts
	probe  *relayProbe
	auth   relayTokenAuth
	logins *recordedRelayLogins
}

func buildRelays(t *testing.T) *relayHarness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := &relayHarness{
		poolHarness: &poolHarness{
			fake: gatewaytest.NewFake(), audit: &recordedAudit{}, spec: route.NewSpec(),
			guards: map[string]*routeGuards{}, denied: map[service.Action]bool{},
		},
		hosts: relayHosts{refused: map[string]bool{}}, probe: &relayProbe{},
		auth: relayTokenAuth{bound: map[string]resourceauthmodels.MethodType{}}, logins: &recordedRelayLogins{},
	}
	h.orgID = h.fake.AddOrg("acme", "")
	permission := allowAll{denied: h.denied}
	stores := service.RelayStores{Relays: h.fake.Relays()}
	svc := service.NewRelayService(t.Context(), logger, &service.RelayDeps{
		Tx:     pgtx.NewInMemoryRunner(stores, h.fake.Snapshot),
		Relays: stores.Relays, Gateways: h.fake.Gateways(), Permission: permission, License: everyFeature{},
		Hosts: h.hosts, Credentials: relayCredentials{}, Probe: h.probe, AuthMethods: h.auth,
		AuthBinder: func(*pgtx.Tx) service.RelayAuthBinder { return h.auth },
	})
	resourceAuth := &stubResourceAuth{}
	loginStores := service.LoginStores{Gateways: h.fake.Gateways(), Relays: h.fake.Relays()}
	login := service.NewLoginService(t.Context(), logger, &service.LoginDeps{
		Tx:       pgtx.NewInMemoryRunner(loginStores, h.fake.Snapshot),
		Gateways: loginStores.Gateways, Relays: loginStores.Relays, Permission: permission,
		Verifier: resourceAuth, Tokens: resourceAuth, AuthMethods: resourceAuth,
		AuthMethodsTx: func(*pgtx.Tx) service.AuthMethodsTx { return resourceAuth },
		Review:        openReview{}, Attach: openReview{},
	})
	relays := handler.NewRelayHandler(svc, login, h.audit, h.logins, relayAuthSecret)
	router := h.router(logger)
	router.Route("/api/v1/relays", relays.RegisterV1)
	router.Route("/api/v2/relays", relays.RegisterV2)
	return h
}

func (h *relayHarness) doWithSecret(t *testing.T, path, body, authorization string) (int, map[string]any) {
	t.Helper()
	req := httptest.NewRequest(http.MethodPost, path, strings.NewReader(body))
	req.Header.Set("Content-Type", "application/json")
	if authorization != "" {
		req.Header.Set("Authorization", authorization)
	}
	rec := httptest.NewRecorder()
	h.api.ServeHTTP(rec, req)
	var object map[string]any
	if err := json.Unmarshal(rec.Body.Bytes(), &object); err != nil {
		t.Fatalf("decode %s: %v", rec.Body.String(), err)
	}
	return rec.Code, object
}

func (h *relayHarness) relayCount(t *testing.T) int {
	t.Helper()
	orgRelays, err := h.fake.Relays().List(t.Context(), &h.orgID)
	if err != nil {
		t.Fatal(err)
	}
	instanceRelays, err := h.fake.Relays().List(t.Context(), nil)
	if err != nil {
		t.Fatal(err)
	}
	return len(orgRelays) + len(instanceRelays)
}

func (h *relayHarness) eventTypes() []audit.EventType {
	types := []audit.EventType{}
	for _, event := range h.audit.events {
		types = append(types, event.Type)
	}
	return types
}

func TestRelayRoutes_OnlyTheListIsPublished(t *testing.T) {
	h := buildRelays(t)
	document, err := json.Marshal(h.spec.Document())
	if err != nil {
		t.Fatal(err)
	}
	if !strings.Contains(string(document), `"getRelays"`) {
		t.Fatal("getRelays is missing from the OpenAPI document")
	}
	for _, hidden := range []string{
		"registerInstanceRelay", "registerOrgRelay", "deleteRelay", "heartbeatInstanceRelay", "heartbeatOrgRelay",
		"createRelay", "getRelay", "listRelayGateways", "updateRelay", "mintRelayEnrollmentToken", "revokeRelayAccess",
		"loginRelay", "connectRelay", "relayHeartbeat",
	} {
		if strings.Contains(string(document), `"`+hidden+`"`) {
			t.Fatalf("%s is published, the TypeScript route hides it", hidden)
		}
	}
}

func TestRelayV2_Lifecycle(t *testing.T) {
	h := buildRelays(t)

	status, created, _ := h.do(t, http.MethodPost, "/api/v2/relays/", `{"name":"relay-1","host":" relay.example.com ","authMethod":{"method":"token"}}`)
	if status != http.StatusOK {
		t.Fatalf("create = %d %v", status, created)
	}
	assertKeys(t, created, "id", "identityId", "name", "host", "createdAt", "updatedAt", "heartbeat", "canRevoke", "authMethod")
	if created["host"] != "relay.example.com" || created["canRevoke"] != true {
		t.Fatalf("created = %v", created)
	}
	id := created["id"].(string)

	status, got, _ := h.do(t, http.MethodGet, "/api/v2/relays/"+id, "")
	if status != http.StatusOK || got["name"] != "relay-1" {
		t.Fatalf("get = %d %v", status, got)
	}
	status, updated, _ := h.do(t, http.MethodPatch, "/api/v2/relays/"+id, `{"host":"relay-2.example.com"}`)
	if status != http.StatusOK || updated["host"] != "relay-2.example.com" {
		t.Fatalf("update = %d %v", status, updated)
	}
	status, _, gateways := h.do(t, http.MethodGet, "/api/v2/relays/"+id+"/gateways", "")
	if status != http.StatusOK || len(gateways) != 0 {
		t.Fatalf("gateways = %d %v", status, gateways)
	}
	status, minted, _ := h.do(t, http.MethodPost, "/api/v2/relays/"+id+"/token-auth/generate-enrollment-token", "")
	if status != http.StatusOK || minted["token"] != "minted-token" {
		t.Fatalf("mint = %d %v", status, minted)
	}
	status, revoked, _ := h.do(t, http.MethodPost, "/api/v2/relays/"+id+"/revoke", "")
	if status != http.StatusOK || revoked["method"] != "token" {
		t.Fatalf("revoke = %d %v", status, revoked)
	}
	status, _, listed := h.do(t, http.MethodGet, "/api/v1/relays/", "")
	if status != http.StatusOK || len(listed) != 1 {
		t.Fatalf("list = %d %v", status, listed)
	}
	assertKeys(t, listed[0].(map[string]any), "id", "createdAt", "updatedAt", "orgId", "identityId", "name", "host", "heartbeat", "healthAlertedAt", "tokenVersion")
	if listed[0].(map[string]any)["tokenVersion"] != float64(1) {
		t.Fatalf("revoke must bump the token version: %v", listed[0])
	}
	status, deleted, _ := h.do(t, http.MethodDelete, "/api/v1/relays/"+id, "")
	if status != http.StatusOK || deleted["id"] != id || h.relayCount(t) != 0 {
		t.Fatalf("delete = %d %v", status, deleted)
	}

	want := []audit.EventType{
		audit.EventTypeRelayCreate, audit.EventTypeResourceAuthMethodCreate, audit.EventTypeRelayUpdate,
		audit.EventTypeRelayEnrollmentTokenCreate, audit.EventTypeResourceAuthMethodRevoke, audit.EventTypeRelayDelete,
	}
	gotTypes := h.eventTypes()
	if len(gotTypes) != len(want) {
		t.Fatalf("audit events = %v, want %v", gotTypes, want)
	}
	for i := range want {
		if gotTypes[i] != want[i] {
			t.Fatalf("audit events = %v, want %v", gotTypes, want)
		}
	}
}

func TestRelayV2_RejectionsLeaveNoRelay(t *testing.T) {
	h := buildRelays(t)
	h.hosts.refused["10.0.0.1"] = true

	cases := []struct {
		name, body string
		denied     service.Action
		status     int
	}{
		{name: "permission", body: `{"name":"relay-1","host":"relay.example.com","authMethod":{"method":"token"}}`, denied: service.ActionCreateRelays, status: http.StatusForbidden},
		{name: "refused host", body: `{"name":"relay-1","host":"10.0.0.1","authMethod":{"method":"token"}}`, status: http.StatusBadRequest},
		{name: "name is not a slug", body: `{"name":"Relay One","host":"relay.example.com","authMethod":{"method":"token"}}`, status: http.StatusUnprocessableEntity},
		{name: "empty host", body: `{"name":"relay-1","host":"  ","authMethod":{"method":"token"}}`, status: http.StatusUnprocessableEntity},
		{name: "kubernetes is not a relay auth method", body: `{"name":"relay-1","host":"relay.example.com","authMethod":{"method":"kubernetes"}}`, status: http.StatusUnprocessableEntity},
		{name: "aws with no restriction", body: `{"name":"relay-1","host":"relay.example.com","authMethod":{"method":"aws","allowedPrincipalArns":"","allowedAccountIds":""}}`, status: http.StatusUnprocessableEntity},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if tc.denied != "" {
				h.denied[tc.denied] = true
				defer delete(h.denied, tc.denied)
			}
			status, body, _ := h.do(t, http.MethodPost, "/api/v2/relays/", tc.body)
			if status != tc.status {
				t.Fatalf("status = %d, want %d (%v)", status, tc.status, body)
			}
			if h.relayCount(t) != 0 || len(h.audit.events) != 0 {
				t.Fatalf("a rejected create left %d relays and %d audit events", h.relayCount(t), len(h.audit.events))
			}
		})
	}
}

func TestRelayV2_UpdateRejectionKeepsTheHost(t *testing.T) {
	h := buildRelays(t)
	_, created, _ := h.do(t, http.MethodPost, "/api/v2/relays/", `{"name":"relay-1","host":"relay.example.com","authMethod":{"method":"token"}}`)
	id := created["id"].(string)
	h.hosts.refused["10.0.0.1"] = true

	status, body, _ := h.do(t, http.MethodPatch, "/api/v2/relays/"+id, `{"host":"10.0.0.1"}`)
	if status != http.StatusBadRequest {
		t.Fatalf("status = %d (%v)", status, body)
	}
	h.denied[service.ActionEditRelays] = true
	status, body, _ = h.do(t, http.MethodPatch, "/api/v2/relays/"+id, `{"host":"other.example.com"}`)
	if status != http.StatusForbidden {
		t.Fatalf("status = %d (%v)", status, body)
	}
	status, body, _ = h.do(t, http.MethodPatch, "/api/v2/relays/4c2f3b5e-6d0a-4a57-9b8b-0e3c1d2f4a5b", `{"host":"other.example.com"}`)
	if status != http.StatusNotFound || body["message"] != "Relay 4c2f3b5e-6d0a-4a57-9b8b-0e3c1d2f4a5b not found" {
		t.Fatalf("unknown relay = %d (%v)", status, body)
	}
	_, got, _ := h.do(t, http.MethodGet, "/api/v2/relays/"+id, "")
	if got["host"] != "relay.example.com" {
		t.Fatalf("a rejected update changed the host: %v", got)
	}
}

func TestRelayV1_InstanceRelayRoutesCheckTheAuthSecret(t *testing.T) {
	h := buildRelays(t)
	register := `{"name":"instance-relay","host":"relay.example.com"}`

	for _, authorization := range []string{"", "Bearer wrong", relayAuthSecret} {
		status, body := h.doWithSecret(t, "/api/v1/relays/register-instance-relay", register, authorization)
		if status != http.StatusUnauthorized || body["message"] != "Invalid relay auth secret" {
			t.Fatalf("register with %q = %d %v", authorization, status, body)
		}
	}
	// The secret is checked before the body.
	if status, _ := h.doWithSecret(t, "/api/v1/relays/register-instance-relay", `{}`, "Bearer wrong"); status != http.StatusUnauthorized {
		t.Fatalf("status = %d", status)
	}
	if h.relayCount(t) != 0 {
		t.Fatal("a refused registration created a relay")
	}

	status, body := h.doWithSecret(t, "/api/v1/relays/register-instance-relay", register, "Bearer "+relayAuthSecret)
	if status != http.StatusOK {
		t.Fatalf("register = %d %v", status, body)
	}
	assertKeys(t, body, "pki", "ssh")
	assertKeys(t, body["pki"].(map[string]any), "serverCertificate", "serverPrivateKey", "clientCertificateChain")
	assertKeys(t, body["ssh"].(map[string]any), "serverCertificate", "serverPrivateKey", "clientCAPublicKey")

	// Registering again with a new host moves the relay instead of adding one.
	h.doWithSecret(t, "/api/v1/relays/register-instance-relay", `{"name":"instance-relay","host":"moved.example.com"}`, "Bearer "+relayAuthSecret)
	instanceRelays, _ := h.fake.Relays().List(t.Context(), nil)
	if len(instanceRelays) != 1 || instanceRelays[0].Host() != "moved.example.com" {
		t.Fatalf("instance relays = %v", instanceRelays)
	}

	status, body = h.doWithSecret(t, "/api/v1/relays/heartbeat-instance-relay", `{"name":"instance-relay"}`, "")
	if status != http.StatusUnauthorized || body["message"] != "Missing authorization header" {
		t.Fatalf("heartbeat without a header = %d %v", status, body)
	}
	status, body = h.doWithSecret(t, "/api/v1/relays/heartbeat-instance-relay", `{"name":"instance-relay"}`, "Bearer "+relayAuthSecret)
	if status != http.StatusOK || body["message"] != "Successfully triggered heartbeat" {
		t.Fatalf("heartbeat = %d %v", status, body)
	}
	instanceRelays, _ = h.fake.Relays().List(t.Context(), nil)
	if instanceRelays[0].Record().Heartbeat == nil {
		t.Fatal("a successful probe must record the heartbeat")
	}

	status, body = h.doWithSecret(t, "/api/v1/relays/heartbeat-instance-relay", `{"name":"missing"}`, "Bearer "+relayAuthSecret)
	if status != http.StatusNotFound || body["message"] != "Relay with name missing not found." {
		t.Fatalf("heartbeat of an unknown relay = %d %v", status, body)
	}
}

func TestRelayV1_UnreachableRelayKeepsItsHeartbeat(t *testing.T) {
	h := buildRelays(t)
	h.doWithSecret(t, "/api/v1/relays/register-instance-relay", `{"name":"instance-relay","host":"relay.example.com"}`, "Bearer "+relayAuthSecret)
	h.probe.err = context.DeadlineExceeded

	status, body := h.doWithSecret(t, "/api/v1/relays/heartbeat-instance-relay", `{"name":"instance-relay"}`, "Bearer "+relayAuthSecret)
	if status != http.StatusBadRequest || body["message"] != "Relay instance-relay is not reachable: context deadline exceeded" {
		t.Fatalf("heartbeat = %d %v", status, body)
	}
	instanceRelays, _ := h.fake.Relays().List(t.Context(), nil)
	if instanceRelays[0].Record().Heartbeat != nil {
		t.Fatal("a failed probe recorded a heartbeat")
	}
}

func TestRelayV2_AwsLoginIsAuditedAsTheRelay(t *testing.T) {
	h := buildRelays(t)
	_, created, _ := h.do(t, http.MethodPost, "/api/v2/relays/", `{"name":"relay-1","host":"relay.example.com","authMethod":{"method":"token"}}`)
	id := created["id"].(string)

	status, body, _ := h.do(t, http.MethodPost, "/api/v2/relays/login", `{"method":"aws","relayId":"`+id+`","iamRequestBody":"Ym9keQ==","iamRequestHeaders":"e30="}`)
	if status != http.StatusOK {
		t.Fatalf("login = %d %v", status, body)
	}
	assertKeys(t, body, "accessToken", "relayId", "tokenType")
	if body["relayId"] != id || body["tokenType"] != "Bearer" {
		t.Fatalf("login = %v", body)
	}
	if len(h.logins.events) != 1 {
		t.Fatalf("login events = %v", h.logins.events)
	}
	event := h.logins.events[0]
	metadata := event.event.Metadata.(map[string]any)
	if event.orgID != h.orgID || event.gatewayID != id || event.event.Type != audit.EventTypeResourceAuthMethodLogin ||
		metadata["resourceType"] != "relay" || metadata["method"] != "aws" || event.userAgentType != audit.UserAgentTypeOther {
		t.Fatalf("login event = %+v", event)
	}

	status, body, _ = h.do(t, http.MethodPost, "/api/v2/relays/login", `{"method":"gcp","relayId":"`+id+`","jwt":"x"}`)
	if status != http.StatusUnprocessableEntity {
		t.Fatalf("gcp login = %d %v", status, body)
	}
}
