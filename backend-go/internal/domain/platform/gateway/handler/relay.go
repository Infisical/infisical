package handler

import (
	"context"
	"crypto/subtle"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/service"
	resourceauthhandler "github.com/infisical/api/internal/domain/platform/resourceauth/handler"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// RelayLoginAudit records a relay login route's audit event on the platform acting in the relay's
// organization, with the relay as actor. Recording never fails the login.
type RelayLoginAudit interface {
	RecordRelayLogin(ctx context.Context, orgID, relayID string, event audit.Event, userAgentType audit.UserAgentType)
}

// RelayHandler serves /api/v1/relays (legacy registration and heartbeat, list, delete) and
// /api/v2/relays. Spec: ee/router/relay-v1-router.ts and relay-v2-router.ts.
type RelayHandler struct {
	svc        *service.RelayService
	login      *service.LoginService
	audit      AuditLog
	loginAudit RelayLoginAudit
	// authSecret is RELAY_AUTH_SECRET, which instance relays present as a bearer token.
	authSecret string
}

func NewRelayHandler(svc *service.RelayService, login *service.LoginService, auditLog AuditLog, loginAudit RelayLoginAudit, authSecret string) *RelayHandler {
	return &RelayHandler{svc: svc, login: login, audit: auditLog, loginAudit: loginAudit, authSecret: authSecret}
}

type relayRes struct {
	ID              string     `json:"id"`
	CreatedAt       time.Time  `json:"createdAt"`
	UpdatedAt       time.Time  `json:"updatedAt"`
	OrgID           *string    `json:"orgId"`
	IdentityID      *string    `json:"identityId"`
	Name            string     `json:"name"`
	Host            string     `json:"host"`
	Heartbeat       *time.Time `json:"heartbeat"`
	HealthAlertedAt *time.Time `json:"healthAlertedAt"`
	TokenVersion    int        `json:"tokenVersion"`
}

func toRelayRes(relay *models.Relay) relayRes {
	rec := relay.Record()
	return relayRes{
		ID: rec.ID, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, OrgID: rec.OrgID, IdentityID: rec.IdentityID,
		Name: rec.Name, Host: rec.Host, Heartbeat: rec.Heartbeat, HealthAlertedAt: rec.HealthAlertedAt,
		TokenVersion: rec.TokenVersion,
	}
}

type relayV2Res struct {
	ID         string     `json:"id"`
	IdentityID *string    `json:"identityId"`
	Name       string     `json:"name"`
	Host       string     `json:"host"`
	CreatedAt  time.Time  `json:"createdAt"`
	UpdatedAt  time.Time  `json:"updatedAt"`
	Heartbeat  *time.Time `json:"heartbeat"`
	CanRevoke  bool       `json:"canRevoke"`
	AuthMethod any        `json:"authMethod"`
}

func toRelayV2Res(relay *models.Relay, authMethod service.AuthMethod) *relayV2Res {
	rec := relay.Record()
	return &relayV2Res{
		ID: rec.ID, IdentityID: rec.IdentityID, Name: rec.Name, Host: rec.Host,
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, Heartbeat: rec.Heartbeat,
		CanRevoke: authMethod.CanRevoke, AuthMethod: authMethodWire(authMethod.View),
	}
}

type relayServerPKIRes struct {
	ServerCertificate      string `json:"serverCertificate"`
	ServerPrivateKey       string `json:"serverPrivateKey"`
	ClientCertificateChain string `json:"clientCertificateChain"`
}

type relayServerSSHRes struct {
	ServerCertificate string `json:"serverCertificate"`
	ServerPrivateKey  string `json:"serverPrivateKey"`
	ClientCAPublicKey string `json:"clientCAPublicKey"`
}

type relayCredentialsRes struct {
	PKI relayServerPKIRes `json:"pki"`
	SSH relayServerSSHRes `json:"ssh"`
}

func toRelayCredentialsRes(credentials *service.RelayServerCredentials) relayCredentialsRes {
	return relayCredentialsRes{
		PKI: relayServerPKIRes{
			ServerCertificate: credentials.PKI.ServerCertificate, ServerPrivateKey: credentials.PKI.ServerPrivateKey,
			ClientCertificateChain: credentials.PKI.ClientCertificateChain,
		},
		SSH: relayServerSSHRes{
			ServerCertificate: credentials.SSH.ServerCertificate, ServerPrivateKey: credentials.SSH.ServerPrivateKey,
			ClientCAPublicKey: credentials.SSH.ClientCAPublicKey,
		},
	}
}

type connectRelayRes struct {
	RelayID string `json:"relayId"`
	relayCredentialsRes
}

// The legacy bodies are validated in the handler: the instance routes check the relay auth
// secret first, so a wrong secret is a 401 whatever the body holds.
type registerRelayReq struct {
	Authorization string `header:"Authorization"`
	Body          struct {
		Host *string `json:"host"`
		Name *string `json:"name"`
	}
}

type heartbeatRelayByNameReq struct {
	Authorization string `header:"Authorization"`
	Body          struct {
		Name *string `json:"name"`
	}
}

type relayLegacyIDReq struct {
	ID string `path:"id"`
}

type relayIDReq struct {
	RelayID string `path:"relayId" validate:"uuid"`
}

type createRelayReq struct {
	Body struct {
		Name       string          `json:"name"`
		Host       string          `json:"host"`
		AuthMethod authMethodInput `json:"authMethod"`
	}
}

type updateRelayReq struct {
	RelayID string `path:"relayId" validate:"uuid"`
	Body    struct {
		Host       *string          `json:"host,omitempty"`
		AuthMethod *authMethodInput `json:"authMethod,omitempty"`
	}
}

type relayGatewayRes struct {
	ID        string     `json:"id"`
	Name      string     `json:"name"`
	CreatedAt time.Time  `json:"createdAt"`
	Heartbeat *time.Time `json:"heartbeat"`
}

type loginRelayReq struct {
	Body struct {
		Method               string  `json:"method" enum:"aws,token"`
		RelayID              *string `json:"relayId,omitempty"`
		IamHTTPRequestMethod *string `json:"iamHttpRequestMethod,omitempty"`
		IamRequestBody       *string `json:"iamRequestBody,omitempty"`
		IamRequestHeaders    *string `json:"iamRequestHeaders,omitempty"`
		Token                *string `json:"token,omitempty"`
	}
}

type loginRelayRes struct {
	AccessToken string `json:"accessToken"`
	RelayID     string `json:"relayId"`
	TokenType   string `json:"tokenType" enum:"Bearer"`
}

var relayTags = []string{"Relays"}

// RegisterV1 mounts the legacy relay routes. Only the list is published.
func (h *RelayHandler) RegisterV1(r *route.Router) {
	identityAuth := route.Auth(auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[registerRelayReq, relayCredentialsRes]{
		Method: http.MethodPost, Path: "/register-instance-relay", OperationID: "registerInstanceRelay",
		Tags: relayTags, Hidden: true, RateLimit: route.WriteLimit,
		Handler: h.registerInstanceRelay,
	})
	route.Register(r, route.Route[registerRelayReq, relayCredentialsRes]{
		Method: http.MethodPost, Path: "/register-org-relay", OperationID: "registerOrgRelay",
		Tags: relayTags, Hidden: true, RateLimit: route.WriteLimit, Auth: identityAuth,
		Handler: h.registerOrgRelay,
	})
	route.Register(r, route.Route[route.Empty, []relayRes]{
		Method: http.MethodGet, Path: "/", OperationID: "getRelays",
		Tags: relayTags, RateLimit: route.ReadLimit,
		Auth:    route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeGatewayAccessToken, auth.AuthModeOAuth),
		Handler: h.list,
	})
	route.Register(r, route.Route[relayLegacyIDReq, relayRes]{
		Method: http.MethodDelete, Path: "/{id}", OperationID: "deleteRelay",
		Tags: relayTags, Hidden: true, RateLimit: route.WriteLimit,
		Auth:    route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: h.delete,
	})
	route.Register(r, route.Route[heartbeatRelayByNameReq, messageRes]{
		Method: http.MethodPost, Path: "/heartbeat-instance-relay", OperationID: "heartbeatInstanceRelay",
		Tags: relayTags, Hidden: true, RateLimit: route.WriteLimit,
		Handler: h.heartbeatInstanceRelay,
	})
	route.Register(r, route.Route[heartbeatRelayByNameReq, messageRes]{
		Method: http.MethodPost, Path: "/heartbeat-org-relay", OperationID: "heartbeatOrgRelay",
		Tags: relayTags, Hidden: true, RateLimit: route.WriteLimit, Auth: identityAuth,
		Handler: h.heartbeatOrgRelay,
	})
}

// RegisterV2 mounts the relay routes. None is published.
func (h *RelayHandler) RegisterV2(r *route.Router) {
	manageAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	readAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	relayAuth := route.Auth(auth.AuthModeRelayAccessToken)

	route.Register(r, route.Route[createRelayReq, relayV2Res]{
		Method: http.MethodPost, Path: "/", OperationID: "createRelay",
		Tags: relayTags, Hidden: true, RateLimit: route.WriteLimit, Auth: manageAuth,
		Handler: h.create,
	})
	// Static paths are declared before /{relayId} so the login and agent routes are never read as ids.
	route.Register(r, route.Route[loginRelayReq, loginRelayRes]{
		Method: http.MethodPost, Path: "/login", OperationID: "loginRelay",
		Tags: relayTags, Hidden: true, RateLimit: ratelimit.ResourceLoginLimit,
		Handler: h.loginRoute,
	})
	route.Register(r, route.Route[route.Empty, connectRelayRes]{
		Method: http.MethodPost, Path: "/connect", OperationID: "connectRelay",
		Tags: relayTags, Hidden: true, RateLimit: route.WriteLimit, Auth: relayAuth,
		Handler: h.connect,
	})
	route.Register(r, route.Route[route.Empty, messageRes]{
		Method: http.MethodPost, Path: "/heartbeat", OperationID: "relayHeartbeat",
		Tags: relayTags, Hidden: true, RateLimit: route.WriteLimit, Auth: relayAuth,
		Handler: h.heartbeat,
	})
	route.Register(r, route.Route[relayIDReq, relayV2Res]{
		Method: http.MethodGet, Path: "/{relayId}", OperationID: "getRelay",
		Tags: relayTags, Hidden: true, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: h.get,
	})
	route.Register(r, route.Route[relayIDReq, []relayGatewayRes]{
		Method: http.MethodGet, Path: "/{relayId}/gateways", OperationID: "listRelayGateways",
		Tags: relayTags, Hidden: true, RateLimit: route.ReadLimit, Auth: readAuth,
		Handler: h.listGateways,
	})
	route.Register(r, route.Route[updateRelayReq, relayV2Res]{
		Method: http.MethodPatch, Path: "/{relayId}", OperationID: "updateRelay",
		Tags: relayTags, Hidden: true, RateLimit: route.WriteLimit, Auth: manageAuth,
		Handler: h.update,
	})
	route.Register(r, route.Route[relayIDReq, enrollmentTokenRes]{
		Method: http.MethodPost, Path: "/{relayId}/token-auth/generate-enrollment-token", OperationID: "mintRelayEnrollmentToken",
		Tags: relayTags, Hidden: true, RateLimit: route.WriteLimit, Auth: manageAuth,
		Handler: h.mintEnrollmentToken,
	})
	route.Register(r, route.Route[relayIDReq, revokeGatewayRes]{
		Method: http.MethodPost, Path: "/{relayId}/revoke", OperationID: "revokeRelayAccess",
		Tags: relayTags, Hidden: true, RateLimit: route.WriteLimit, Auth: manageAuth,
		Handler: h.revoke,
	})
}

func relayRef(relayID string) resourceauthmodels.ResourceRef {
	return resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceRelay, ID: relayID}
}

func (h *RelayHandler) presentsAuthSecret(authorization string) bool {
	if h.authSecret == "" || authorization == "" {
		return false
	}
	return subtle.ConstantTimeCompare([]byte(authorization), []byte("Bearer "+h.authSecret)) == 1
}

func relayHostField(host *string) (string, error) {
	if host == nil {
		return "", errutil.Invalid("Required", "host")
	}
	if utf8.RuneCountInString(*host) > 255 {
		return "", errutil.Invalid("String must contain at most 255 character(s)", "host")
	}
	return *host, nil
}

func relayNameField(name *string) (string, error) {
	if name == nil {
		return "", errutil.Invalid("Required", "name")
	}
	return slugName(*name)
}

func (req *registerRelayReq) fields() (host, name string, err error) {
	if host, err = relayHostField(req.Body.Host); err != nil {
		return "", "", err
	}
	name, err = relayNameField(req.Body.Name)
	return host, name, err
}

func (h *RelayHandler) registerInstanceRelay(ctx context.Context, req *registerRelayReq) (*relayCredentialsRes, error) {
	if !h.presentsAuthSecret(req.Authorization) {
		return nil, errutil.Unauthorized("Invalid relay auth secret")
	}
	host, name, err := req.fields()
	if err != nil {
		return nil, err
	}
	credentials, err := h.svc.RegisterInstanceRelay(ctx, name, host)
	if err != nil {
		return nil, err
	}
	res := toRelayCredentialsRes(credentials)
	return &res, nil
}

func (h *RelayHandler) registerOrgRelay(ctx context.Context, req *registerRelayReq) (*relayCredentialsRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	host, name, err := req.fields()
	if err != nil {
		return nil, err
	}
	credentials, err := h.svc.RegisterOrgRelay(ctx, actor, name, host)
	if err != nil {
		return nil, err
	}
	res := toRelayCredentialsRes(credentials)
	return &res, nil
}

func (h *RelayHandler) list(ctx context.Context, _ *route.Empty) (*[]relayRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	relays, err := h.svc.List(ctx, actor)
	if err != nil {
		return nil, err
	}
	res := make([]relayRes, 0, len(relays))
	for _, relay := range relays {
		res = append(res, toRelayRes(relay))
	}
	return &res, nil
}

func (h *RelayHandler) delete(ctx context.Context, req *relayLegacyIDReq) (*relayRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	relay, err := h.svc.Delete(ctx, actor, req.ID)
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type:     audit.EventTypeRelayDelete,
		Metadata: audit.RelayDeleteEventMetadata{RelayID: relay.ID(), Name: relay.Name()},
	}})
	res := toRelayRes(relay)
	return &res, nil
}

func (h *RelayHandler) heartbeatInstanceRelay(ctx context.Context, req *heartbeatRelayByNameReq) (*messageRes, error) {
	switch {
	case h.authSecret == "":
		return nil, errutil.Unauthorized("Relay authentication not configured")
	case req.Authorization == "":
		return nil, errutil.Unauthorized("Missing authorization header")
	case !h.presentsAuthSecret(req.Authorization):
		return nil, errutil.Unauthorized("Invalid relay auth secret")
	}
	name, err := relayNameField(req.Body.Name)
	if err != nil {
		return nil, err
	}
	if err := h.svc.HeartbeatByName(ctx, nil, name); err != nil {
		return nil, err
	}
	return &messageRes{Message: "Successfully triggered heartbeat"}, nil
}

func (h *RelayHandler) heartbeatOrgRelay(ctx context.Context, req *heartbeatRelayByNameReq) (*messageRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	name, err := relayNameField(req.Body.Name)
	if err != nil {
		return nil, err
	}
	if err := h.svc.HeartbeatByName(ctx, actor, name); err != nil {
		return nil, err
	}
	return &messageRes{Message: "Successfully triggered heartbeat"}, nil
}

// relayAuthMethod applies the relay's settable auth methods: AWS and token only.
func relayAuthMethod(in *authMethodInput) (resourceauth.SetMethodInput, error) {
	method := resourceauthmodels.MethodType(in.Method)
	if method != resourceauthmodels.MethodAws && method != resourceauthmodels.MethodToken {
		return resourceauth.SetMethodInput{}, errutil.Invalid("Invalid input", "authMethod")
	}
	return in.toSetMethodInput()
}

// relayHost applies z.string().trim().min(1).max(255).
func relayHost(host string) (string, error) {
	host = strings.TrimSpace(host)
	switch {
	case host == "":
		return "", errutil.Invalid("String must contain at least 1 character(s)", "host")
	case utf8.RuneCountInString(host) > 255:
		return "", errutil.Invalid("String must contain at most 255 character(s)", "host")
	}
	return host, nil
}

func (h *RelayHandler) create(ctx context.Context, req *createRelayReq) (*relayV2Res, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	name, err := slugName(req.Body.Name)
	if err != nil {
		return nil, err
	}
	host, err := relayHost(req.Body.Host)
	if err != nil {
		return nil, err
	}
	authMethod, err := relayAuthMethod(&req.Body.AuthMethod)
	if err != nil {
		return nil, err
	}
	created, err := h.svc.Create(ctx, actor, name, host, authMethod)
	if err != nil {
		return nil, err
	}
	relay := created.Relay
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type:     audit.EventTypeRelayCreate,
		Metadata: audit.RelayCreateEventMetadata{RelayID: relay.ID(), Name: relay.Name()},
	}})
	if view, ok := created.AuthMethod.View.(*resourceauth.AuthMethodView); ok {
		h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
			Type:     audit.EventTypeResourceAuthMethodCreate,
			Metadata: resourceauthhandler.AuditMetadata(relayRef(relay.ID()), relay.Name(), view),
		}})
	}
	return toRelayV2Res(relay, created.AuthMethod), nil
}

func (h *RelayHandler) get(ctx context.Context, req *relayIDReq) (*relayV2Res, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	detail, err := h.svc.Get(ctx, actor, req.RelayID)
	if err != nil {
		return nil, err
	}
	return toRelayV2Res(detail.Relay, detail.AuthMethod), nil
}

func (h *RelayHandler) listGateways(ctx context.Context, req *relayIDReq) (*[]relayGatewayRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	gateways, err := h.svc.ConnectedGateways(ctx, actor, req.RelayID)
	if err != nil {
		return nil, err
	}
	res := make([]relayGatewayRes, 0, len(gateways))
	for _, gateway := range gateways {
		rec := gateway.Record()
		res = append(res, relayGatewayRes{ID: rec.ID, Name: rec.Name, CreatedAt: rec.CreatedAt, Heartbeat: rec.Heartbeat})
	}
	return &res, nil
}

func (h *RelayHandler) update(ctx context.Context, req *updateRelayReq) (*relayV2Res, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	host := ""
	if req.Body.Host != nil {
		if host, err = relayHost(*req.Body.Host); err != nil {
			return nil, err
		}
	}
	var authMethod *resourceauth.SetMethodInput
	if req.Body.AuthMethod != nil {
		input, err := relayAuthMethod(req.Body.AuthMethod)
		if err != nil {
			return nil, err
		}
		authMethod = &input
	}

	var relay *models.Relay
	if host != "" {
		if relay, err = h.svc.UpdateHost(ctx, actor, req.RelayID, host); err != nil {
			return nil, err
		}
		h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
			Type:     audit.EventTypeRelayUpdate,
			Metadata: audit.RelayUpdateEventMetadata{RelayID: req.RelayID, Name: relay.Name(), Host: host},
		}})
	} else if relay, err = h.svc.FindInOrg(ctx, req.RelayID, actor.OrgID.String()); err != nil {
		return nil, err
	}

	if authMethod != nil {
		change, err := h.login.SetAuthMethod(ctx, actor, relayRef(req.RelayID), *authMethod)
		if err != nil {
			return nil, err
		}
		h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
			Type:     audit.EventTypeResourceAuthMethodUpdate,
			Metadata: resourceauthhandler.AuditMetadata(relayRef(req.RelayID), relay.Name(), change.AuthMethod),
		}})
	}
	detail, err := h.svc.AuthMethodOf(ctx, actor, relay)
	if err != nil {
		return nil, err
	}
	return toRelayV2Res(relay, detail.AuthMethod), nil
}

func (h *RelayHandler) mintEnrollmentToken(ctx context.Context, req *relayIDReq) (*enrollmentTokenRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	minted, err := h.login.MintEnrollmentToken(ctx, actor, relayRef(req.RelayID))
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type:     audit.EventTypeRelayEnrollmentTokenCreate,
		Metadata: audit.RelayEnrollmentTokenCreateEventMetadata{TokenID: minted.ID, Name: minted.ResourceName},
	}})
	return &enrollmentTokenRes{Token: minted.Token, ExpiresAt: minted.ExpiresAt}, nil
}

func (h *RelayHandler) revoke(ctx context.Context, req *relayIDReq) (*revokeGatewayRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	revoked, err := h.login.RevokeAccess(ctx, actor, relayRef(req.RelayID))
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type: audit.EventTypeResourceAuthMethodRevoke,
		Metadata: audit.ResourceAuthMethodRevokeEventMetadata{
			ResourceType: string(resourceauthmodels.ResourceRelay), ResourceID: req.RelayID,
			Method: string(revoked.Method), ResourceName: revoked.ResourceName,
		},
	}})
	return &revokeGatewayRes{Method: string(revoked.Method)}, nil
}

func (h *RelayHandler) connect(ctx context.Context, _ *route.Empty) (*connectRelayRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	relayID := actor.ActorID.String()
	credentials, err := h.svc.Connect(ctx, relayID)
	if err != nil {
		return nil, err
	}
	return &connectRelayRes{RelayID: relayID, relayCredentialsRes: toRelayCredentialsRes(credentials)}, nil
}

func (h *RelayHandler) heartbeat(ctx context.Context, _ *route.Empty) (*messageRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	if err := h.svc.Heartbeat(ctx, actor.ActorID.String()); err != nil {
		return nil, err
	}
	return &messageRes{Message: "Successfully triggered heartbeat"}, nil
}

func (h *RelayHandler) loginRoute(ctx context.Context, req *loginRelayReq) (*loginRelayRes, error) {
	body := &req.Body
	switch resourceauthmodels.MethodType(body.Method) {
	case resourceauthmodels.MethodAws:
		relayID, err := loginResourceID(body.RelayID, "relayId")
		if err != nil {
			return nil, err
		}
		signed, err := awsSignedRequest(body.IamHTTPRequestMethod, body.IamRequestBody, body.IamRequestHeaders)
		if err != nil {
			return nil, err
		}
		result, err := h.login.LoginWithAws(ctx, relayRef(relayID), signed)
		if err != nil {
			h.recordRefusal(ctx, err)
			return nil, err
		}
		h.recordLogin(ctx, &result.LoginResult, audit.UserAgentTypeOther, map[string]any{
			"method": "aws", "methodConfigId": result.ConfigID, "principalArn": result.PrincipalArn, "accountId": result.AccountID,
		})
		return relayBearer(&result.LoginResult), nil

	case resourceauthmodels.MethodToken:
		if body.Token == nil {
			return nil, errutil.Invalid("Required", "token")
		}
		if *body.Token == "" {
			return nil, errutil.Invalid("String must contain at least 1 character(s)", "token")
		}
		result, err := h.login.LoginWithToken(ctx, *body.Token, resourceauthmodels.ResourceRelay)
		if err != nil {
			return nil, err
		}
		h.recordLogin(ctx, &result.LoginResult, audit.UserAgentTypeCLI, map[string]any{
			"method": "token", "methodConfigId": result.ResourceID, "enrollmentTokenId": result.EnrollmentTokenID,
		})
		return relayBearer(&result.LoginResult), nil
	}
	return nil, errutil.Invalid("Invalid discriminator value. Expected 'aws' | 'token'", "method")
}

func relayBearer(result *service.LoginResult) *loginRelayRes {
	return &loginRelayRes{AccessToken: result.AccessToken, RelayID: result.ResourceID, TokenType: "Bearer"}
}

func (h *RelayHandler) recordLogin(ctx context.Context, result *service.LoginResult, userAgentType audit.UserAgentType, methodFields map[string]any) {
	h.loginAudit.RecordRelayLogin(ctx, result.OrgID, result.ResourceID,
		audit.Event{Type: audit.EventTypeResourceAuthMethodLogin, Metadata: loginAuditMetadata(resourceauthmodels.ResourceRelay, result, methodFields)},
		userAgentType)
}

// recordRefusal audits an AWS login refusal that names the relay. Any other error is not
// audited: there is no organization to record it in.
func (h *RelayHandler) recordRefusal(ctx context.Context, err error) {
	var refusal *resourceauthmodels.LoginRefusalError
	if !errors.As(err, &refusal) {
		return
	}
	resourceID, _ := refusal.Details["resourceId"].(string)
	orgID, _ := refusal.Details["orgId"].(string)
	if resourceID == "" {
		return
	}
	h.loginAudit.RecordRelayLogin(ctx, orgID, resourceID, audit.Event{
		Type:     audit.EventTypeResourceAuthMethodLoginFailed,
		Metadata: refusalAuditMetadata(resourceauthmodels.ResourceRelay, refusal, resourceauthmodels.MethodAws),
	}, audit.UserAgentTypeOther)
}
