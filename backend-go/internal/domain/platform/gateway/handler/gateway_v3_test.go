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

	"github.com/infisical/api/internal/domain/platform/gateway/handler"
	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/service"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/kubernetes"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// stubResourceAuth accepts every credential unless refusal is set, and links every enrollment
// token to tokenGatewayID.
type stubResourceAuth struct {
	refusal        error
	tokenGatewayID string
	setTo          *resourceauth.SetMethodParams
}

func (s *stubResourceAuth) VerifyAws(context.Context, resourceauth.LoginTarget, awssts.SignedRequest) (*resourceauth.AwsLogin, error) {
	if s.refusal != nil {
		return nil, s.refusal
	}
	return &resourceauth.AwsLogin{ConfigID: "aws-config", PrincipalArn: "arn:aws:iam::123456789012:role/gw", AccountID: "123456789012"}, nil
}

func (s *stubResourceAuth) VerifyGcp(context.Context, resourceauth.LoginTarget, string) (*resourceauth.GcpLogin, error) {
	if s.refusal != nil {
		return nil, s.refusal
	}
	return &resourceauth.GcpLogin{ConfigID: "gcp-config", ServiceAccountEmail: "gw@p.iam.gserviceaccount.com"}, nil
}

func (s *stubResourceAuth) VerifyKubernetes(context.Context, resourceauth.LoginTarget, string, resourceauth.KubernetesProxyResolver) (*resourceauth.KubernetesLogin, error) {
	if s.refusal != nil {
		return nil, s.refusal
	}
	return &resourceauth.KubernetesLogin{ConfigID: "config", Namespace: "infisical", ServiceAccountName: "gateway"}, nil
}

func (s *stubResourceAuth) FindKubernetesProxyOf(context.Context, resourceauthmodels.ResourceRef) (*resourceauth.KubernetesProxy, error) {
	return nil, nil
}

// openReview finds no review cycle and lets every reviewer attach.
type openReview struct{}

func (openReview) ProxyResolver() resourceauth.KubernetesProxyResolver {
	return func(context.Context, resourceauth.KubernetesProxyRequest) (kubernetes.Target, error) {
		return kubernetes.Target{}, nil
	}
}

func (openReview) AssertNoProxyCycle(context.Context, string, service.KubernetesProxyChoice) error {
	return nil
}

func (openReview) AssertKubernetesProxyAttachable(context.Context, *auth.Identity, service.KubernetesProxy, string) error {
	return nil
}

func (openReview) PreflightKubernetes(context.Context, string, *resourceauth.KubernetesDestinationInput, resourceauth.KubernetesProxyResolver) error {
	return nil
}

func (openReview) EncryptKubernetesSecrets(context.Context, string, *string, *string) (resourceauth.EncryptedKubernetesSecrets, error) {
	return resourceauth.EncryptedKubernetesSecrets{}, nil
}

func (s *stubResourceAuth) VerifyEnrollmentToken(context.Context, string, resourceauthmodels.ResourceType) (*resourceauth.VerifiedEnrollmentToken, error) {
	return &resourceauth.VerifiedEnrollmentToken{
		Resource:          resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceGateway, ID: s.tokenGatewayID},
		EnrollmentTokenID: "enrollment-token-id",
	}, nil
}

func (s *stubResourceAuth) MintEnrollmentToken(context.Context, resourceauthmodels.ResourceRef, string) (*resourceauth.MintedEnrollmentToken, error) {
	return &resourceauth.MintedEnrollmentToken{ID: "enrollment-token-id", Token: "minted-token", ExpiresAt: time.Now().Add(time.Hour)}, nil
}

func (s *stubResourceAuth) IssueAccessToken(resourceauthmodels.ResourceRef, string, int) (string, error) {
	return "access-token", nil
}

func (s *stubResourceAuth) FindMethod(context.Context, resourceauthmodels.ResourceRef) (resourceauthmodels.MethodType, error) {
	return resourceauthmodels.MethodToken, nil
}

func (s *stubResourceAuth) SetMethod(_ context.Context, in *resourceauth.SetMethodParams) (*resourceauth.AuthMethodView, error) {
	s.setTo = in
	return &resourceauth.AuthMethodView{Method: in.AuthMethod.Method}, nil
}

func (s *stubResourceAuth) ConsumeEnrollmentToken(context.Context, string) error { return nil }

func (s *stubResourceAuth) DropPendingTokens(context.Context, resourceauthmodels.ResourceRef) error {
	return nil
}

type loginEvent struct {
	orgID, gatewayID string
	event            audit.Event
	userAgentType    audit.UserAgentType
}

type recordedLogins struct{ events []loginEvent }

func (r *recordedLogins) RecordGatewayLogin(_ context.Context, orgID, gatewayID string, event audit.Event, userAgentType audit.UserAgentType) {
	r.events = append(r.events, loginEvent{orgID, gatewayID, event, userAgentType})
}

type gatewayV3Harness struct {
	*poolHarness
	resourceAuth *stubResourceAuth
	logins       *recordedLogins
}

func buildGatewaysV3(t *testing.T) *gatewayV3Harness {
	t.Helper()
	logger := slog.New(slog.NewTextHandler(io.Discard, nil))
	h := &gatewayV3Harness{
		poolHarness: &poolHarness{
			fake: gatewaytest.NewFake(), audit: &recordedAudit{}, spec: route.NewSpec(),
			guards: map[string]*routeGuards{}, denied: map[service.Action]bool{},
		},
		resourceAuth: &stubResourceAuth{}, logins: &recordedLogins{},
	}
	h.orgID = h.fake.AddOrg("acme", "")
	permission := allowAll{denied: h.denied}
	svc := service.NewGatewayService(t.Context(), logger, &service.GatewayDeps{
		Tx: pgtx.NewInMemoryRunner(
			service.GatewayStores{Gateways: h.fake.Gateways(), Locks: gatewaytest.NoLocks{}}, h.fake.Snapshot),
		License:    everyFeature{},
		AuthBinder: func(*pgtx.Tx) service.GatewayAuthBinder { return boundAuthMethod{} },
		Gateways:   h.fake.Gateways(), Usage: &gatewayUsage{}, Permission: permission,
		Reviewers: noReviewers{}, AuthMethods: tokenAuthMethod{}, Load: recordedLoad{},
		Kubernetes: openReview{}, Review: openReview{}, Attach: openReview{},
	})
	stores := service.LoginStores{Gateways: h.fake.Gateways(), Relays: h.fake.Relays()}
	login := service.NewLoginService(t.Context(), logger, &service.LoginDeps{
		Tx:       pgtx.NewInMemoryRunner(stores, h.fake.Snapshot),
		Gateways: stores.Gateways, Relays: stores.Relays, Permission: permission,
		Verifier: h.resourceAuth, Tokens: h.resourceAuth, AuthMethods: h.resourceAuth,
		AuthMethodsTx: func(*pgtx.Tx) service.AuthMethodsTx { return h.resourceAuth },
		Review:        openReview{}, Attach: openReview{},
	})
	releases := fixedReleases{{Version: "9.0.0", PublishedAt: time.Now()}}
	h.router(logger).Route("/api/v3/gateways", handler.NewGatewayV3Handler(svc, login, releases, h.audit, h.logins).Register)
	return h
}

// seedGateway shadows the pool harness's identity-bound gateway with one that has its own auth
// method, which is the only kind whose auth method can be changed or revoked.
func (h *gatewayV3Harness) seedGateway(t *testing.T, name string) string {
	t.Helper()
	gateway, err := models.NewGateway(models.NewGatewayInput{OrgID: h.orgID, Name: name}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	saved, err := h.fake.Gateways().Insert(t.Context(), gateway)
	if err != nil {
		t.Fatal(err)
	}
	return saved.ID()
}

func TestGatewayV3Routes_Contract(t *testing.T) {
	h := buildGatewaysV3(t)
	id := h.seedGateway(t, "gw-1")
	h.resourceAuth.tokenGatewayID = id
	manage := []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken}
	read := []auth.AuthMode{auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth}

	cases := []struct {
		method, path, pattern, operationID, body string
		limit                                    route.RateLimit
		modes                                    []auth.AuthMode
		status                                   int
		published                                bool
	}{
		{http.MethodPost, "/", "", "createGateway", `{"name":"gw","authMethod":{"method":"token"}}`, route.WriteLimit, manage, 200, true},
		{http.MethodGet, "/" + id, "/{gatewayId}", "getGateway", "", route.ReadLimit, read, 200, true},
		{http.MethodPatch, "/" + id, "/{gatewayId}", "updateGateway", `{}`, route.WriteLimit, manage, 200, true},
		{http.MethodPost, "/" + id + "/token-auth/generate-enrollment-token", "/{gatewayId}/token-auth/generate-enrollment-token", "mintGatewayEnrollmentToken", "", route.WriteLimit, manage, 200, true},
		{http.MethodPost, "/login", "/login", "loginGateway", `{"method":"token","token":"t"}`, ratelimit.ResourceLoginLimit, nil, 200, false},
		{http.MethodPost, "/token-auth/enroll", "/token-auth/enroll", "enrollGatewayWithToken", `{"token":"t"}`, ratelimit.ResourceLoginLimit, nil, 200, false},
		{http.MethodPost, "/connect", "/connect", "connectGateway", `{"relayName":" "}`, route.WriteLimit, []auth.AuthMode{auth.AuthModeGatewayAccessToken}, 422, false},
		{http.MethodPost, "/" + id + "/revoke", "/{gatewayId}/revoke", "revokeGatewayAccess", "", route.WriteLimit, manage, 200, false},
	}
	document, err := json.Marshal(h.spec.Document())
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range cases {
		t.Run(tc.operationID, func(t *testing.T) {
			status, body, _ := h.do(t, tc.method, "/api/v3/gateways"+tc.path, tc.body)
			if status != tc.status {
				t.Fatalf("status = %d, want %d (%v)", status, tc.status, body)
			}
			if tc.status == 501 && body["error"] != "NotImplemented" {
				t.Fatalf("body = %v", body)
			}
			guards := h.guards[tc.method+" /api/v3/gateways"+tc.pattern]
			if guards == nil {
				t.Fatalf("route not reached; have %v", h.guards)
			}
			if guards.limit != tc.limit || !reflect.DeepEqual(guards.modes, tc.modes) {
				t.Fatalf("guards = %+v, want %s %v", guards, tc.limit, tc.modes)
			}
			if strings.Contains(string(document), `"operationId":"`+tc.operationID+`"`) != tc.published {
				t.Fatalf("operationId %s published = %v, want %v", tc.operationID, !tc.published, tc.published)
			}
		})
	}
}

var gatewayV3Keys = []string{
	"id", "identityId", "relayId", "name", "createdAt", "updatedAt", "heartbeat", "heartbeatTTL", "directAddress",
	"directHeartbeat", "cliVersion", "cliVersionReportedAt", "canRevoke", "authMethod",
}

func TestGatewayV3_GetAndUpdate(t *testing.T) {
	h := buildGatewaysV3(t)
	id := h.seedGateway(t, "gw-1")

	status, body, _ := h.do(t, http.MethodGet, "/api/v3/gateways/"+id, "")
	if status != 200 {
		t.Fatalf("get = %d %v", status, body)
	}
	assertKeys(t, body, append([]string{"recommendedCliVersion"}, gatewayV3Keys...)...)
	if body["canRevoke"] != true || body["authMethod"].(map[string]any)["method"] != "token" {
		t.Fatalf("body = %v", body)
	}

	status, body, _ = h.do(t, http.MethodPatch, "/api/v3/gateways/"+id,
		`{"name":"renamed","authMethod":{"method":"aws","allowedPrincipalArns":"","allowedAccountIds":"123456789012"}}`)
	if status != 200 {
		t.Fatalf("patch = %d %v", status, body)
	}
	assertKeys(t, body, gatewayV3Keys...)
	if body["name"] != "renamed" {
		t.Fatalf("body = %v", body)
	}
	if h.resourceAuth.setTo == nil || h.resourceAuth.setTo.AuthMethod.Aws.AllowedAccountIDs != "123456789012" {
		t.Fatalf("auth method set to %+v", h.resourceAuth.setTo)
	}
	if len(h.audit.events) != 2 || h.audit.events[0].Type != audit.EventTypeResourceAuthMethodUpdate || h.audit.events[1].Type != audit.EventTypeGatewayUpdate {
		t.Fatalf("audit = %+v", h.audit.events)
	}
	renamed := h.audit.events[1].Metadata.(audit.GatewayUpdateEventMetadata)
	if renamed.Name != "renamed" || renamed.PreviousName != "gw-1" {
		t.Fatalf("rename audit = %+v", renamed)
	}
}

func TestGatewayV3_UpdateRejections(t *testing.T) {
	h := buildGatewaysV3(t)
	id := h.seedGateway(t, "gw-1")
	h.seedGateway(t, "taken")

	cases := []struct {
		name, body string
		status     int
		message    string
	}{
		{"name taken leaves the auth method alone", `{"name":"taken","authMethod":{"method":"token"}}`, 400, ""},
		{"aws without an allowlist", `{"authMethod":{"method":"aws","allowedPrincipalArns":"","allowedAccountIds":""}}`, 422, "At least one of allowedPrincipalArns or allowedAccountIds must be set"},
		{"gcp with only a zone", `{"authMethod":{"method":"gcp","allowedServiceAccounts":"","allowedProjects":"","allowedZones":"us-east1-b"}}`, 422, "At least one of allowedServiceAccounts or allowedProjects must be set."},
		{"gcp iam with projects", `{"authMethod":{"method":"gcp","type":"iam","allowedServiceAccounts":"gw@p.iam.gserviceaccount.com","allowedProjects":"my-project","allowedZones":""}}`, 422, "Allowed projects and zones only apply to the Compute Engine token type."},
		{"identity is read-only", `{"authMethod":{"method":"identity"}}`, 422, ""},
		{"name is a slug", `{"name":"Not A Slug"}`, 422, "name field can only contain lowercase letters, numbers, and hyphens"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, body, _ := h.do(t, http.MethodPatch, "/api/v3/gateways/"+id, tc.body)
			if status != tc.status {
				t.Fatalf("status = %d, want %d (%v)", status, tc.status, body)
			}
			raw, _ := json.Marshal(body)
			if !strings.Contains(string(raw), tc.message) {
				t.Fatalf("body = %s, want %q", raw, tc.message)
			}
			if h.resourceAuth.setTo != nil || len(h.audit.events) != 0 {
				t.Fatalf("the rejection changed something: %+v %+v", h.resourceAuth.setTo, h.audit.events)
			}
			_, got, _ := h.do(t, http.MethodGet, "/api/v3/gateways/"+id, "")
			if got["name"] != "gw-1" {
				t.Fatalf("gateway renamed to %v", got["name"])
			}
		})
	}
}

func TestGatewayV3_MintAndRevoke(t *testing.T) {
	h := buildGatewaysV3(t)
	id := h.seedGateway(t, "gw-1")

	status, body, _ := h.do(t, http.MethodPost, "/api/v3/gateways/"+id+"/token-auth/generate-enrollment-token", "")
	if status != 200 || body["token"] != "minted-token" || body["expiresAt"] == nil || len(body) != 2 {
		t.Fatalf("mint = %d %v", status, body)
	}
	minted := h.audit.events[0]
	if minted.Type != audit.EventTypeGatewayEnrollmentTokenCreate ||
		minted.Metadata != (audit.GatewayEnrollmentTokenCreateEventMetadata{TokenID: "enrollment-token-id", Name: "gw-1"}) {
		t.Fatalf("mint audit = %+v", minted)
	}

	status, body, _ = h.do(t, http.MethodPost, "/api/v3/gateways/"+id+"/revoke", "")
	if status != 200 || !reflect.DeepEqual(body, map[string]any{"method": "token"}) {
		t.Fatalf("revoke = %d %v", status, body)
	}
	revoked := h.audit.events[1]
	want := audit.ResourceAuthMethodRevokeEventMetadata{ResourceType: "gateway", ResourceID: id, Method: "token", ResourceName: "gw-1"}
	if revoked.Type != audit.EventTypeResourceAuthMethodRevoke || revoked.Metadata != want {
		t.Fatalf("revoke audit = %+v", revoked)
	}

	h.denied[service.ActionRevokeGatewayAccess] = true
	if status, body, _ = h.do(t, http.MethodPost, "/api/v3/gateways/"+id+"/revoke", ""); status != 403 {
		t.Fatalf("revoke without permission = %d %v", status, body)
	}
	if len(h.audit.events) != 2 {
		t.Fatalf("a refused revoke was audited: %+v", h.audit.events)
	}
}

func TestGatewayV3_Login(t *testing.T) {
	h := buildGatewaysV3(t)
	id := h.seedGateway(t, "gw-1")
	h.resourceAuth.tokenGatewayID = id

	status, body, _ := h.do(t, http.MethodPost, "/api/v3/gateways/login",
		`{"method":"aws","gatewayId":"`+id+`","iamRequestBody":"Ym9keQ==","iamRequestHeaders":"e30="}`)
	if status != 200 || !reflect.DeepEqual(body, map[string]any{"accessToken": "access-token", "gatewayId": id, "tokenType": "Bearer"}) {
		t.Fatalf("aws login = %d %v", status, body)
	}
	aws := h.logins.events[0]
	wantAws := map[string]any{
		"resourceType": "gateway", "resourceId": id, "resourceName": "gw-1", "method": "aws",
		"methodConfigId": "aws-config", "principalArn": "arn:aws:iam::123456789012:role/gw", "accountId": "123456789012",
	}
	if aws.orgID != h.orgID || aws.gatewayID != id || aws.userAgentType != audit.UserAgentTypeOther ||
		aws.event.Type != audit.EventTypeResourceAuthMethodLogin || !reflect.DeepEqual(aws.event.Metadata, wantAws) {
		t.Fatalf("aws audit = %+v", aws)
	}

	status, body, _ = h.do(t, http.MethodPost, "/api/v3/gateways/login", `{"method":"token","token":"t"}`)
	if status != 200 || body["gatewayId"] != id {
		t.Fatalf("token login = %d %v", status, body)
	}
	token := h.logins.events[1]
	wantToken := map[string]any{
		"resourceType": "gateway", "resourceId": id, "resourceName": "gw-1", "method": "token",
		"methodConfigId": id, "enrollmentTokenId": "enrollment-token-id",
	}
	if token.userAgentType != audit.UserAgentTypeCLI || !reflect.DeepEqual(token.event.Metadata, wantToken) {
		t.Fatalf("token audit = %+v", token)
	}

	status, body, _ = h.do(t, http.MethodPost, "/api/v3/gateways/token-auth/enroll", `{"token":"t"}`)
	if status != 200 || !reflect.DeepEqual(body, map[string]any{"accessToken": "access-token", "gatewayId": id}) {
		t.Fatalf("deprecated enroll = %d %v", status, body)
	}
}

func TestGatewayV3_LoginRefusals(t *testing.T) {
	h := buildGatewaysV3(t)
	id := h.seedGateway(t, "gw-1")
	h.resourceAuth.refusal = resourceauthmodels.RefuseLogin("account_not_allowed", "Access denied: AWS account ID not allowed.",
		resourceauthmodels.LoginContext{ResourceID: id, OrgID: h.orgID, ResourceName: "gw-1"}, map[string]any{"accountId": "999999999999"})

	status, body, _ := h.do(t, http.MethodPost, "/api/v3/gateways/login",
		`{"method":"aws","gatewayId":"`+id+`","iamRequestBody":"Ym9keQ==","iamRequestHeaders":"e30="}`)
	if status != 401 || body["message"] != "Access denied: AWS account ID not allowed." || body["details"] != nil {
		t.Fatalf("refused login = %d %v", status, body)
	}
	if len(h.logins.events) != 1 {
		t.Fatalf("audit = %+v", h.logins.events)
	}
	failed := h.logins.events[0]
	want := map[string]any{
		"resourceType": "gateway", "resourceId": id, "resourceName": "gw-1", "method": "aws",
		"reasonCode": "account_not_allowed", "message": "Access denied: AWS account ID not allowed.", "accountId": "999999999999",
	}
	if failed.event.Type != audit.EventTypeResourceAuthMethodLoginFailed || failed.orgID != h.orgID || !reflect.DeepEqual(failed.event.Metadata, want) {
		t.Fatalf("failed audit = %+v", failed)
	}

	cases := []struct {
		name, body string
		status     int
	}{
		{"unknown method", `{"method":"identity"}`, 422},
		{"aws without a gateway", `{"method":"aws","iamRequestBody":"","iamRequestHeaders":""}`, 422},
		{"aws with a GET", `{"method":"aws","gatewayId":"` + id + `","iamHttpRequestMethod":"GET","iamRequestBody":"","iamRequestHeaders":""}`, 422},
		{"gcp without a jwt", `{"method":"gcp","gatewayId":"` + id + `"}`, 422},
		{"token without a token", `{"method":"token"}`, 422},
		{"kubernetes without a jwt", `{"method":"kubernetes","gatewayId":"` + id + `"}`, 422},
		{"unknown gateway", `{"method":"gcp","gatewayId":"7c9e6679-7425-40de-944b-e07fc1f90ae7","jwt":"j"}`, 401},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, body, _ := h.do(t, http.MethodPost, "/api/v3/gateways/login", tc.body)
			if status != tc.status {
				t.Fatalf("status = %d, want %d (%v)", status, tc.status, body)
			}
			if len(h.logins.events) != 1 {
				t.Fatalf("an unauditable rejection was audited: %+v", h.logins.events)
			}
		})
	}
}

// boundAuthMethod accepts the auth method of a new gateway.
type boundAuthMethod struct{}

func (boundAuthMethod) Bind(context.Context, resourceauthmodels.ResourceRef, *resourceauth.BindInput) error {
	return nil
}

func TestGatewayV3Create_AuditsTheGatewayAndItsAuthMethod(t *testing.T) {
	h := buildGatewaysV3(t)
	status, body, _ := h.do(t, http.MethodPost, "/api/v3/gateways", `{"name":"gw-new","authMethod":{"method":"token"}}`)
	if status != 200 || body["name"] != "gw-new" || body["identityId"] != nil {
		t.Fatalf("create = %d %v", status, body)
	}
	if _, ok := body["authMethod"]; !ok {
		t.Fatalf("no authMethod in %v", body)
	}
	if len(h.audit.events) == 0 || h.audit.events[0].Type != audit.EventTypeGatewayCreate {
		t.Fatalf("audit = %+v", h.audit.events)
	}

	for _, rejected := range []string{`{"name":"Not A Slug","authMethod":{"method":"token"}}`, `{"name":"gw-other","authMethod":{"method":"nope"}}`} {
		before := len(h.audit.events)
		if status, body, _ := h.do(t, http.MethodPost, "/api/v3/gateways", rejected); status != 422 {
			t.Fatalf("%s = %d %v", rejected, status, body)
		}
		if len(h.audit.events) != before {
			t.Fatal("a rejected create was audited")
		}
	}
	if status, _, _ := h.do(t, http.MethodPost, "/api/v3/gateways", `{"name":"gw-new","authMethod":{"method":"token"}}`); status != 400 {
		t.Fatalf("duplicate name = %d", status)
	}
}

func TestGatewayV3Create_KubernetesAuthMethodSchema(t *testing.T) {
	h := buildGatewaysV3(t)
	gatewayID := "7c9e6679-7425-40de-944b-e07fc1f90ae7"
	cases := []struct {
		name, authMethod string
		messages         []string
	}{
		{"no namespaces or names", `{"method":"kubernetes","kubernetesHost":"https://k8s.example.com"}`,
			[]string{"At least one of allowedNamespaces or allowedNames must be set"}},
		{"api mode without a host", `{"method":"kubernetes","allowedNamespaces":"default"}`,
			[]string{"A Kubernetes host is required unless the review mode is Gateway as Reviewer"}},
		{"gateway mode with a pool and a host", `{"method":"kubernetes","tokenReviewMode":"gateway","gatewayPoolId":"` + gatewayID + `","kubernetesHost":"https://k8s.example.com","allowedNames":"gw"}`,
			[]string{
				"Gateway review mode requires a specific gateway to perform the review",
				"A gateway pool cannot perform the review, because its membership can change after this is saved. Select a specific gateway.",
				"A Kubernetes host does not apply when the gateway performs the review. Remove it.",
			}},
		{"both a gateway and a pool", `{"method":"kubernetes","gatewayId":"` + gatewayID + `","gatewayPoolId":"` + gatewayID + `","kubernetesHost":"https://k8s.example.com","allowedNames":"gw"}`,
			[]string{"Select either a gateway or a gateway pool to review tokens, not both"}},
		{"a host over http", `{"method":"kubernetes","kubernetesHost":"http://k8s.example.com","allowedNames":"gw"}`,
			[]string{"Kubernetes host must use https"}},
		{"a bad gateway id", `{"method":"kubernetes","gatewayId":"nope","kubernetesHost":"https://k8s.example.com","allowedNames":"gw"}`,
			[]string{"Invalid uuid"}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			status, body, _ := h.do(t, http.MethodPost, "/api/v3/gateways", `{"name":"gw-k8s","authMethod":`+tc.authMethod+`}`)
			if status != 422 {
				t.Fatalf("status = %d %v", status, body)
			}
			issues, _ := body["message"].([]any)
			if len(issues) != len(tc.messages) {
				t.Fatalf("issues = %v, want %v", issues, tc.messages)
			}
			for i, issue := range issues {
				if got := issue.(map[string]any)["message"]; got != tc.messages[i] {
					t.Fatalf("issue %d = %v, want %q", i, got, tc.messages[i])
				}
			}
		})
	}

	status, body, _ := h.do(t, http.MethodPost, "/api/v3/gateways", `{"name":"gw-k8s","authMethod":{"method":"kubernetes","kubernetesHost":"k8s.example.com:6443","allowedNamespaces":"default"}}`)
	if status != 200 {
		t.Fatalf("a valid Kubernetes create = %d %v", status, body)
	}
}
