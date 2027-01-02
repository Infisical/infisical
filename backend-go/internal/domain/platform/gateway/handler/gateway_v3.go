package handler

import (
	"context"
	"errors"
	"net/http"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/service"
	"github.com/infisical/api/internal/domain/platform/resourceauth/clients/awssts"
	resourceauthhandler "github.com/infisical/api/internal/domain/platform/resourceauth/handler"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	audit "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// LoginAudit records a login route's audit event. Login routes have no request actor, so the
// event goes on the platform acting in the gateway's organization, with the gateway as actor.
// Recording never fails the login.
type LoginAudit interface {
	RecordGatewayLogin(ctx context.Context, orgID, gatewayID string, event audit.Event, userAgentType audit.UserAgentType)
}

// GatewayV3Handler serves /api/v3/gateways (gateway-v3-router.ts).
type GatewayV3Handler struct {
	svc        *service.GatewayService
	login      *service.LoginService
	releases   CLIReleases
	audit      AuditLog
	loginAudit LoginAudit
}

func NewGatewayV3Handler(svc *service.GatewayService, login *service.LoginService, releases CLIReleases, auditLog AuditLog, loginAudit LoginAudit) *GatewayV3Handler {
	return &GatewayV3Handler{svc: svc, login: login, releases: releases, audit: auditLog, loginAudit: loginAudit}
}

type gatewayV3Res struct {
	ID                   string     `json:"id"`
	IdentityID           *string    `json:"identityId"`
	RelayID              *string    `json:"relayId"`
	Name                 string     `json:"name"`
	CreatedAt            time.Time  `json:"createdAt"`
	UpdatedAt            time.Time  `json:"updatedAt"`
	Heartbeat            *time.Time `json:"heartbeat"`
	HeartbeatTTL         *int       `json:"heartbeatTTL"`
	DirectAddress        *string    `json:"directAddress"`
	DirectHeartbeat      *time.Time `json:"directHeartbeat"`
	CLIVersion           *string    `json:"cliVersion" doc:"The CLI release the gateway last connected with."`
	CLIVersionReportedAt *time.Time `json:"cliVersionReportedAt" doc:"When the gateway last reported its CLI release."`
	CanRevoke            bool       `json:"canRevoke"`
	AuthMethod           any        `json:"authMethod"`
}

type gatewayV3DetailRes struct {
	gatewayV3Res
	RecommendedCLIVersion *string `json:"recommendedCliVersion" doc:"The newest CLI release, when updating the gateway to it is recommended."`
}

func toGatewayV3Res(gateway *models.Gateway, authMethod service.AuthMethod) gatewayV3Res {
	rec := gateway.Record()
	return gatewayV3Res{
		ID: rec.ID, IdentityID: rec.IdentityID, RelayID: rec.RelayID, Name: rec.Name,
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
		Heartbeat: rec.Heartbeat, HeartbeatTTL: rec.HeartbeatTTL,
		DirectAddress: rec.DirectAddress, DirectHeartbeat: rec.DirectHeartbeat,
		CLIVersion: rec.CLIVersion, CLIVersionReportedAt: rec.CLIVersionReportedAt,
		CanRevoke: authMethod.CanRevoke, AuthMethod: authMethodWire(authMethod.View),
	}
}

// authMethodInput is the union of the settable auth methods, discriminated on Method. `identity`
// is read-only and never accepted.
type authMethodInput struct {
	Method string `json:"method" enum:"aws,gcp,kubernetes,token"`

	AllowedPrincipalArns *string `json:"allowedPrincipalArns,omitempty" doc:"The comma-separated list of trusted IAM principal ARNs that are allowed to authenticate."`
	AllowedAccountIDs    *string `json:"allowedAccountIds,omitempty" doc:"The comma-separated list of trusted AWS account IDs that are allowed to authenticate."`

	Type                   *string `json:"type,omitempty" enum:"gce,iam" doc:"The GCP token type to accept."`
	AllowedServiceAccounts *string `json:"allowedServiceAccounts,omitempty"`
	AllowedProjects        *string `json:"allowedProjects,omitempty"`
	AllowedZones           *string `json:"allowedZones,omitempty"`

	KubernetesHost       *string `json:"kubernetesHost,omitempty"`
	CaCertificate        *string `json:"caCertificate,omitempty"`
	TokenReviewerJwt     *string `json:"tokenReviewerJwt,omitempty"`
	TokenReviewMode      *string `json:"tokenReviewMode,omitempty" enum:"api,gateway"`
	GatewayID            *string `json:"gatewayId,omitempty"`
	GatewayPoolID        *string `json:"gatewayPoolId,omitempty"`
	AllowedNamespaces    *string `json:"allowedNamespaces,omitempty"`
	AllowedNames         *string `json:"allowedNames,omitempty"`
	AllowedAudience      *string `json:"allowedAudience,omitempty"`
	VerifyTLSCertificate *bool   `json:"verifyTlsCertificate,omitempty"`
}

func requiredString(value *string, field string) (string, error) {
	if value == nil {
		return "", errutil.Issues(errutil.Required("string", "authMethod", field))
	}
	return *value, nil
}

// toSetMethodInput applies the settable auth method input schemas.
func (in *authMethodInput) toSetMethodInput() (resourceauth.SetMethodInput, error) {
	var out resourceauth.SetMethodInput
	switch resourceauthmodels.MethodType(in.Method) {
	case resourceauthmodels.MethodAws:
		arns, err := requiredString(in.AllowedPrincipalArns, "allowedPrincipalArns")
		if err != nil {
			return out, err
		}
		accounts, err := requiredString(in.AllowedAccountIDs, "allowedAccountIds")
		if err != nil {
			return out, err
		}
		if arns, err = resourceauthhandler.NormalizePrincipalArns(arns, "allowedPrincipalArns"); err != nil {
			return out, err
		}
		if accounts, err = resourceauthhandler.NormalizeAccountIDs(accounts, "allowedAccountIds"); err != nil {
			return out, err
		}
		if utf8.RuneCountInString(accounts) > 2048 {
			return out, errutil.Invalid("Allowed account IDs must be at most 2048 characters", "authMethod", "allowedAccountIds")
		}
		if strings.TrimSpace(arns) == "" && strings.TrimSpace(accounts) == "" {
			return out, errutil.Invalid("At least one of allowedPrincipalArns or allowedAccountIds must be set", "authMethod", "allowedPrincipalArns")
		}
		return resourceauth.SetMethodInput{
			Method: resourceauthmodels.MethodAws,
			Aws:    &resourceauth.AwsInput{AllowedPrincipalArns: arns, AllowedAccountIDs: accounts},
		}, nil

	case resourceauthmodels.MethodGcp:
		gcpType := resourceauthmodels.GcpAuthGce
		if in.Type != nil {
			gcpType = resourceauthmodels.GcpAuthType(*in.Type)
			if gcpType != resourceauthmodels.GcpAuthGce && gcpType != resourceauthmodels.GcpAuthIam {
				return out, errutil.Issues(errutil.InvalidEnum([]string{"gce", "iam"}, *in.Type, "authMethod", "type"))
			}
		}
		accounts, err := requiredString(in.AllowedServiceAccounts, "allowedServiceAccounts")
		if err != nil {
			return out, err
		}
		projects, err := requiredString(in.AllowedProjects, "allowedProjects")
		if err != nil {
			return out, err
		}
		zones, err := requiredString(in.AllowedZones, "allowedZones")
		if err != nil {
			return out, err
		}
		if accounts, err = resourceauthhandler.ValidateAllowedServiceAccounts(accounts, "allowedServiceAccounts"); err != nil {
			return out, err
		}
		if projects, err = resourceauthhandler.ValidateAllowedProjects(projects, "allowedProjects"); err != nil {
			return out, err
		}
		if zones, err = resourceauthhandler.ValidateAllowedZones(zones, "allowedZones"); err != nil {
			return out, err
		}
		if strings.TrimSpace(accounts) == "" && strings.TrimSpace(projects) == "" {
			return out, errutil.Invalid("At least one of allowedServiceAccounts or allowedProjects must be set. A zone on its own restricts nothing, because any GCP customer can create an instance in a given zone.", "authMethod", "allowedServiceAccounts")
		}
		if gcpType == resourceauthmodels.GcpAuthIam && (strings.TrimSpace(projects) != "" || strings.TrimSpace(zones) != "") {
			return out, errutil.Invalid("Allowed projects and zones only apply to the Compute Engine token type. Restrict an IAM service account token by service account instead.", "authMethod", "allowedProjects")
		}
		return resourceauth.SetMethodInput{
			Method: resourceauthmodels.MethodGcp,
			Gcp:    &resourceauth.GcpInput{Type: gcpType, AllowedServiceAccounts: accounts, AllowedProjects: projects, AllowedZones: zones},
		}, nil

	case resourceauthmodels.MethodKubernetes:
		return in.toKubernetesInput()

	case resourceauthmodels.MethodToken:
		return resourceauth.SetMethodInput{Method: resourceauthmodels.MethodToken}, nil
	}
	return out, errutil.Issues(authMethodUnionIssues(in, gatewayAuthMethods)...)
}

type createGatewayV3Req struct {
	Body struct {
		Name       *string          `json:"name" doc:"The name of the gateway."`
		AuthMethod *authMethodInput `json:"authMethod" doc:"How the gateway authenticates."`
	}
}

type gatewayIDParamReq struct {
	GatewayID string `path:"gatewayId" validate:"uuid"`
}

type updateGatewayV3Req struct {
	GatewayID string `path:"gatewayId" validate:"uuid"`
	Body      struct {
		Name       *string          `json:"name,omitempty" doc:"The new name of the gateway."`
		AuthMethod *authMethodInput `json:"authMethod,omitempty" doc:"The new auth method of the gateway."`
	}
}

type enrollmentTokenRes struct {
	Token     string    `json:"token"`
	ExpiresAt time.Time `json:"expiresAt"`
}

type revokeGatewayRes struct {
	Method string `json:"method" enum:"aws,gcp,kubernetes,token"`
}

// loginGatewayReq is the union of the login bodies, discriminated on Method.
type loginGatewayReq struct {
	Body struct {
		Method               string  `json:"method" enum:"aws,gcp,kubernetes,token"`
		GatewayID            *string `json:"gatewayId,omitempty" doc:"The ID of the gateway to log in as."`
		IamHTTPRequestMethod *string `json:"iamHttpRequestMethod,omitempty" doc:"The HTTP request method used in the signed request."`
		IamRequestBody       *string `json:"iamRequestBody,omitempty" doc:"The base64-encoded body of the signed request."`
		IamRequestHeaders    *string `json:"iamRequestHeaders,omitempty" doc:"The base64-encoded headers of the sts:GetCallerIdentity signed request."`
		Jwt                  *string `json:"jwt,omitempty" doc:"The GCP identity token or Kubernetes service account token."`
		Token                *string `json:"token,omitempty" doc:"The enrollment token."`
	}
}

type loginGatewayRes struct {
	AccessToken string `json:"accessToken"`
	GatewayID   string `json:"gatewayId"`
	TokenType   string `json:"tokenType" enum:"Bearer"`
}

type enrollGatewayReq struct {
	Body struct {
		Token *string `json:"token" validate:"required,min=1"`
	}
}

type enrollGatewayRes struct {
	AccessToken string `json:"accessToken"`
	GatewayID   string `json:"gatewayId"`
}

const (
	awsSignedRequestBodyMaxLength    = 1024
	awsSignedRequestHeadersMaxLength = 16384
)

func (h *GatewayV3Handler) Register(r *route.Router) {
	manageAuth := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[createGatewayV3Req, gatewayV3Res]{
		Method:      http.MethodPost,
		Path:        "/",
		OperationID: "createGateway",
		Tags:        []string{"Gateways"},
		RateLimit:   route.WriteLimit,
		Auth:        manageAuth,
		Handler:     h.create,
	})
	route.Register(r, route.Route[gatewayIDParamReq, gatewayV3DetailRes]{
		Method:      http.MethodGet,
		Path:        "/{gatewayId}",
		OperationID: "getGateway",
		Tags:        []string{"Gateways"},
		RateLimit:   route.ReadLimit,
		Auth:        gatewayReadAuth,
		Handler:     h.get,
	})
	route.Register(r, route.Route[updateGatewayV3Req, gatewayV3Res]{
		Method:      http.MethodPatch,
		Path:        "/{gatewayId}",
		OperationID: "updateGateway",
		Tags:        []string{"Gateways"},
		RateLimit:   route.WriteLimit,
		Auth:        manageAuth,
		Handler:     h.update,
	})
	route.Register(r, route.Route[gatewayIDParamReq, enrollmentTokenRes]{
		Method:      http.MethodPost,
		Path:        "/{gatewayId}/token-auth/generate-enrollment-token",
		OperationID: "mintGatewayEnrollmentToken",
		Tags:        []string{"Gateways"},
		RateLimit:   route.WriteLimit,
		Auth:        manageAuth,
		Handler:     h.mintEnrollmentToken,
	})
	route.Register(r, route.Route[gatewayIDParamReq, revokeGatewayRes]{
		Method:      http.MethodPost,
		Path:        "/{gatewayId}/revoke",
		OperationID: "revokeGatewayAccess",
		Hidden:      true,
		Tags:        []string{"Gateways"},
		RateLimit:   route.WriteLimit,
		Auth:        manageAuth,
		Handler:     h.revoke,
	})
	route.Register(r, route.Route[loginGatewayReq, loginGatewayRes]{
		Method:      http.MethodPost,
		Path:        "/login",
		OperationID: "loginGateway",
		Hidden:      true,
		Tags:        []string{"Gateways"},
		RateLimit:   ratelimit.ResourceLoginLimit,
		Handler:     h.loginRoute,
	})
	// Kept for deployed gateway CLIs that hardcode this URL. New CLIs use POST /login.
	route.Register(r, route.Route[enrollGatewayReq, enrollGatewayRes]{
		Method:      http.MethodPost,
		Path:        "/token-auth/enroll",
		OperationID: "enrollGatewayWithToken",
		Hidden:      true,
		Deprecated:  true,
		RateLimit:   ratelimit.ResourceLoginLimit,
		Handler:     h.enroll,
	})
	route.Register(r, route.Route[connectGatewayReq, agentConnectRes]{
		Method:      http.MethodPost,
		Path:        "/connect",
		OperationID: "connectGateway",
		Hidden:      true,
		Tags:        []string{"Gateways"},
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeGatewayAccessToken),
		Validate:    validateConnectGateway,
		Handler:     h.connect,
	})
}

func (h *GatewayV3Handler) create(ctx context.Context, req *createGatewayV3Req) (*gatewayV3Res, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	issues := slugIssues("name", req.Body.Name, 32)
	issues = append(issues, authMethodUnionIssues(req.Body.AuthMethod, gatewayAuthMethods)...)
	if err := errutil.Issues(issues...); err != nil {
		return nil, err
	}
	name := *req.Body.Name
	authMethod, err := req.Body.AuthMethod.toSetMethodInput()
	if err != nil {
		return nil, err
	}
	created, err := h.svc.Create(ctx, actor, name, authMethod)
	if err != nil {
		return nil, err
	}
	gateway := created.Gateway
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type:     audit.EventTypeGatewayCreate,
		Metadata: audit.GatewayCreateEventMetadata{GatewayID: gateway.ID(), Name: gateway.Name()},
	}})
	// The allowlist is the authorization, so it belongs in the log at creation, not only on edit.
	if view, ok := created.AuthMethod.View.(*resourceauth.AuthMethodView); ok {
		h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
			Type:     audit.EventTypeResourceAuthMethodCreate,
			Metadata: resourceauthhandler.AuditMetadata(gatewayRef(gateway.ID()), gateway.Name(), view),
		}})
	}
	res := toGatewayV3Res(gateway, created.AuthMethod)
	return &res, nil
}

func (h *GatewayV3Handler) get(ctx context.Context, req *gatewayIDParamReq) (*gatewayV3DetailRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	detail, err := h.svc.Get(ctx, actor, req.GatewayID)
	if err != nil {
		return nil, err
	}
	return &gatewayV3DetailRes{
		gatewayV3Res:          toGatewayV3Res(detail.Gateway, detail.AuthMethod),
		RecommendedCLIVersion: detail.Gateway.RecommendedCLIVersion(h.releases.List(ctx), time.Now()),
	}, nil
}

func (h *GatewayV3Handler) update(ctx context.Context, req *updateGatewayV3Req) (*gatewayV3Res, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	name := ""
	if req.Body.Name != nil {
		if name, err = slugName(*req.Body.Name); err != nil {
			return nil, err
		}
	}
	var authMethod *resourceauth.SetMethodInput
	if req.Body.AuthMethod != nil {
		input, err := req.Body.AuthMethod.toSetMethodInput()
		if err != nil {
			return nil, err
		}
		authMethod = &input
	}
	resource := resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceGateway, ID: req.GatewayID}

	// Before the auth method is touched, so the usual rejection leaves nothing applied.
	if name != "" {
		if err := h.svc.AssertNameAvailable(ctx, actor, req.GatewayID, name); err != nil {
			return nil, err
		}
	}
	// Auth first: it is the half that fails, so a rejection cannot leave behind a rename.
	if authMethod != nil {
		change, err := h.login.SetAuthMethod(ctx, actor, resource, *authMethod)
		if err != nil {
			return nil, err
		}
		// Before the rename, so a failed rename cannot lose the record.
		h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
			Type:     audit.EventTypeResourceAuthMethodUpdate,
			Metadata: resourceauthhandler.AuditMetadata(resource, change.ResourceName, change.AuthMethod),
		}})
	}
	// Held onto for the response: it comes from the primary, and a lagging replica read would
	// hand back the old name.
	var renamed *models.Gateway
	if name != "" {
		result, err := h.svc.Rename(ctx, actor, req.GatewayID, name)
		if err != nil {
			return nil, err
		}
		if result.Gateway == nil {
			return nil, errutil.NotFound("Gateway %s not found", req.GatewayID)
		}
		renamed = result.Gateway
		if result.PreviousName != renamed.Name() {
			h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
				Type:     audit.EventTypeGatewayUpdate,
				Metadata: audit.GatewayUpdateEventMetadata{GatewayID: renamed.ID(), Name: renamed.Name(), PreviousName: result.PreviousName},
			}})
		}
	}
	detail, err := h.svc.Get(ctx, actor, req.GatewayID)
	if err != nil {
		return nil, err
	}
	gateway := detail.Gateway
	if renamed != nil {
		gateway = renamed
	}
	res := toGatewayV3Res(gateway, detail.AuthMethod)
	return &res, nil
}

func (h *GatewayV3Handler) mintEnrollmentToken(ctx context.Context, req *gatewayIDParamReq) (*enrollmentTokenRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	resource := resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceGateway, ID: req.GatewayID}
	minted, err := h.login.MintEnrollmentToken(ctx, actor, resource)
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type:     audit.EventTypeGatewayEnrollmentTokenCreate,
		Metadata: audit.GatewayEnrollmentTokenCreateEventMetadata{TokenID: minted.ID, Name: minted.ResourceName},
	}})
	return &enrollmentTokenRes{Token: minted.Token, ExpiresAt: minted.ExpiresAt}, nil
}

func (h *GatewayV3Handler) revoke(ctx context.Context, req *gatewayIDParamReq) (*revokeGatewayRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	resource := resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceGateway, ID: req.GatewayID}
	revoked, err := h.login.RevokeAccess(ctx, actor, resource)
	if err != nil {
		return nil, err
	}
	h.audit.Record(ctx, actor, &audit.RecordInput{Event: audit.Event{
		Type: audit.EventTypeResourceAuthMethodRevoke,
		Metadata: audit.ResourceAuthMethodRevokeEventMetadata{
			ResourceType: string(resourceauthmodels.ResourceGateway), ResourceID: req.GatewayID,
			Method: string(revoked.Method), ResourceName: revoked.ResourceName,
		},
	}})
	return &revokeGatewayRes{Method: string(revoked.Method)}, nil
}

func loginGatewayID(value *string) (string, error) {
	return loginResourceID(value, "gatewayId")
}

// loginResourceID reads the uuid a login body names its gateway or relay with.
func loginResourceID(value *string, field string) (string, error) {
	if value == nil {
		return "", errutil.Issues(errutil.Required("string", field))
	}
	id := strings.TrimSpace(*value)
	if _, err := uuid.Parse(id); err != nil || len(id) != 36 {
		return "", errutil.Issues(errutil.InvalidString("uuid", field))
	}
	return id, nil
}

func loginJwt(value *string) (string, error) {
	if value == nil {
		return "", errutil.Issues(errutil.Required("string", "jwt"))
	}
	jwt := strings.TrimSpace(*value)
	switch {
	case jwt == "":
		return "", errutil.Issues(errutil.TooSmall(errutil.SizeString, 1, "", "jwt"))
	case utf8.RuneCountInString(jwt) > 8192:
		return "", errutil.Issues(errutil.TooBig(errutil.SizeString, 8192, "", "jwt"))
	}
	return jwt, nil
}

func (h *GatewayV3Handler) loginRoute(ctx context.Context, req *loginGatewayReq) (*loginGatewayRes, error) {
	body := &req.Body
	switch resourceauthmodels.MethodType(body.Method) {
	case resourceauthmodels.MethodAws:
		gatewayID, err := loginGatewayID(body.GatewayID)
		if err != nil {
			return nil, err
		}
		signed, err := awsSignedRequest(body.IamHTTPRequestMethod, body.IamRequestBody, body.IamRequestHeaders)
		if err != nil {
			return nil, err
		}
		result, err := h.login.LoginWithAws(ctx, gatewayRef(gatewayID), signed)
		if err != nil {
			h.recordRefusal(ctx, err, resourceauthmodels.MethodAws)
			return nil, err
		}
		h.recordLogin(ctx, &result.LoginResult, audit.UserAgentTypeOther, map[string]any{
			"method": "aws", "methodConfigId": result.ConfigID, "principalArn": result.PrincipalArn, "accountId": result.AccountID,
		})
		return bearer(&result.LoginResult), nil

	case resourceauthmodels.MethodGcp:
		gatewayID, err := loginGatewayID(body.GatewayID)
		if err != nil {
			return nil, err
		}
		jwt, err := loginJwt(body.Jwt)
		if err != nil {
			return nil, err
		}
		result, err := h.login.LoginWithGcp(ctx, gatewayRef(gatewayID), jwt)
		if err != nil {
			h.recordRefusal(ctx, err, resourceauthmodels.MethodGcp)
			return nil, err
		}
		h.recordLogin(ctx, &result.LoginResult, audit.UserAgentTypeOther, map[string]any{
			"method": "gcp", "methodConfigId": result.ConfigID,
			"gcpServiceAccountEmail": result.ServiceAccountEmail, "gcpProjectId": result.ProjectID, "gcpZone": result.Zone,
		})
		return bearer(&result.LoginResult), nil

	case resourceauthmodels.MethodKubernetes:
		gatewayID, err := loginGatewayID(body.GatewayID)
		if err != nil {
			return nil, err
		}
		jwt, err := loginJwt(body.Jwt)
		if err != nil {
			return nil, err
		}
		result, err := h.login.LoginWithKubernetes(ctx, gatewayRef(gatewayID), jwt)
		if err != nil {
			h.recordRefusal(ctx, err, resourceauthmodels.MethodKubernetes)
			return nil, err
		}
		h.recordLogin(ctx, &result.LoginResult, audit.UserAgentTypeOther, map[string]any{
			"method": "kubernetes", "methodConfigId": result.ConfigID,
			"kubernetesNamespace": result.Namespace, "kubernetesServiceAccountName": result.ServiceAccountName,
		})
		return bearer(&result.LoginResult), nil

	case resourceauthmodels.MethodToken:
		if body.Token == nil {
			return nil, errutil.Issues(errutil.Required("string", "token"))
		}
		if *body.Token == "" {
			return nil, errutil.Issues(errutil.TooSmall(errutil.SizeString, 1, "", "token"))
		}
		result, err := h.loginWithToken(ctx, *body.Token)
		if err != nil {
			return nil, err
		}
		return bearer(result), nil
	}
	return nil, errutil.Issues(errutil.InvalidDiscriminator(gatewayAuthMethods, "method"))
}

func (h *GatewayV3Handler) enroll(ctx context.Context, req *enrollGatewayReq) (*enrollGatewayRes, error) {
	result, err := h.loginWithToken(ctx, *req.Body.Token)
	if err != nil {
		return nil, err
	}
	return &enrollGatewayRes{AccessToken: result.AccessToken, GatewayID: result.ResourceID}, nil
}

func (h *GatewayV3Handler) loginWithToken(ctx context.Context, token string) (*service.LoginResult, error) {
	result, err := h.login.LoginWithToken(ctx, token, resourceauthmodels.ResourceGateway)
	if err != nil {
		return nil, err
	}
	h.recordLogin(ctx, &result.LoginResult, audit.UserAgentTypeCLI, map[string]any{
		"method": "token", "methodConfigId": result.ResourceID, "enrollmentTokenId": result.EnrollmentTokenID,
	})
	return &result.LoginResult, nil
}

func gatewayRef(gatewayID string) resourceauthmodels.ResourceRef {
	return resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceGateway, ID: gatewayID}
}

func bearer(result *service.LoginResult) *loginGatewayRes {
	return &loginGatewayRes{AccessToken: result.AccessToken, GatewayID: result.ResourceID, TokenType: "Bearer"}
}

// awsSignedRequest applies awsSignedRequestFields (aws-login-schema.ts).
func awsSignedRequest(method, body, headers *string) (awssts.SignedRequest, error) {
	signed := awssts.SignedRequest{HTTPRequestMethod: http.MethodPost}
	if method != nil {
		signed.HTTPRequestMethod = strings.TrimSpace(*method)
		if utf8.RuneCountInString(signed.HTTPRequestMethod) > 8 {
			return signed, errutil.Issues(errutil.TooBig(errutil.SizeString, 8, "", "iamHttpRequestMethod"))
		}
		if !strings.EqualFold(signed.HTTPRequestMethod, http.MethodPost) {
			return signed, errutil.Issues(errutil.Custom("Only POST is supported", "iamHttpRequestMethod"))
		}
	}
	if body == nil {
		return signed, errutil.Issues(errutil.Required("string", "iamRequestBody"))
	}
	if utf8.RuneCountInString(*body) > awsSignedRequestBodyMaxLength {
		return signed, errutil.Issues(errutil.TooBig(errutil.SizeString, 1024, "", "iamRequestBody"))
	}
	if headers == nil {
		return signed, errutil.Issues(errutil.Required("string", "iamRequestHeaders"))
	}
	if utf8.RuneCountInString(*headers) > awsSignedRequestHeadersMaxLength {
		return signed, errutil.Issues(errutil.TooBig(errutil.SizeString, 16384, "", "iamRequestHeaders"))
	}
	signed.RequestBody, signed.RequestHeaders = *body, *headers
	return signed, nil
}

// loginAuditMetadata is the resource-auth-method-login event's metadata. methodFields are the
// method's own keys, whose names are frozen.
func loginAuditMetadata(resourceType resourceauthmodels.ResourceType, result *service.LoginResult, methodFields map[string]any) map[string]any {
	metadata := map[string]any{"resourceType": string(resourceType), "resourceId": result.ResourceID, "resourceName": result.ResourceName}
	for key, value := range methodFields {
		if value != "" {
			metadata[key] = value
		}
	}
	return metadata
}

func (h *GatewayV3Handler) recordLogin(ctx context.Context, result *service.LoginResult, userAgentType audit.UserAgentType, methodFields map[string]any) {
	h.loginAudit.RecordGatewayLogin(ctx, result.OrgID, result.ResourceID,
		audit.Event{Type: audit.EventTypeResourceAuthMethodLogin, Metadata: loginAuditMetadata(resourceauthmodels.ResourceGateway, result, methodFields)},
		userAgentType)
}

// refusalAuditFields maps what the caller presented, as Resource Auth names it in a refusal's
// details, to the audit metadata key of each method.
var refusalAuditFields = map[resourceauthmodels.MethodType]map[string]string{
	resourceauthmodels.MethodAws: {"principalArn": "principalArn", "accountId": "accountId"},
	resourceauthmodels.MethodGcp: {"serviceAccountEmail": "gcpServiceAccountEmail", "projectId": "gcpProjectId", "zone": "gcpZone"},
	resourceauthmodels.MethodKubernetes: {
		"namespace": "kubernetesNamespace", "serviceAccountName": "kubernetesServiceAccountName",
	},
}

// refusalAuditMetadata is the resource-auth-method-login-failed event's metadata for a refusal
// that names its resource.
func refusalAuditMetadata(resourceType resourceauthmodels.ResourceType, refusal *resourceauthmodels.LoginRefusalError, method resourceauthmodels.MethodType) map[string]any {
	metadata := map[string]any{
		"resourceType": string(resourceType), "resourceId": refusal.Details["resourceId"], "method": string(method),
		"reasonCode": string(refusal.Reason), "message": refusal.Message,
	}
	if name, ok := refusal.Details["resourceName"].(string); ok && name != "" {
		metadata["resourceName"] = name
	}
	for detailKey, auditKey := range refusalAuditFields[method] {
		if value, ok := refusal.Details[detailKey].(string); ok && value != "" {
			metadata[auditKey] = value
		}
	}
	return metadata
}

// recordRefusal writes the login-failed event for a refusal that names the gateway. Any other
// error, and a refusal for an unknown gateway, is not audited: there is no organization to
// record it in.
func (h *GatewayV3Handler) recordRefusal(ctx context.Context, err error, method resourceauthmodels.MethodType) {
	var refusal *resourceauthmodels.LoginRefusalError
	if !errors.As(err, &refusal) {
		return
	}
	resourceID, _ := refusal.Details["resourceId"].(string)
	orgID, _ := refusal.Details["orgId"].(string)
	if resourceID == "" {
		return
	}
	h.loginAudit.RecordGatewayLogin(ctx, orgID, resourceID, audit.Event{
		Type:     audit.EventTypeResourceAuthMethodLoginFailed,
		Metadata: refusalAuditMetadata(resourceauthmodels.ResourceGateway, refusal, method),
	}, audit.UserAgentTypeOther)
}

func trimmedWithin(value *string, limit int, field string) (*string, error) {
	if value == nil {
		return nil, nil
	}
	trimmed := strings.TrimSpace(*value)
	if utf8.RuneCountInString(trimmed) > limit {
		return nil, errutil.Issues(errutil.TooBig(errutil.SizeString, limit, "", "authMethod", field))
	}
	return &trimmed, nil
}

func optionalUUID(value *string, field string) (string, error) {
	if value == nil {
		return "", nil
	}
	if _, err := uuid.Parse(*value); err != nil || len(*value) != 36 {
		return "", errutil.Issues(errutil.InvalidString("uuid", "authMethod", field))
	}
	return *value, nil
}

// toKubernetesInput applies the Kubernetes input schema: field checks first, then every refinement,
// reported together as Zod does.
func (in *authMethodInput) toKubernetesInput() (resourceauth.SetMethodInput, error) {
	var out resourceauth.SetMethodInput
	var host string
	if in.KubernetesHost != nil {
		normalized, err := resourceauthhandler.NormalizeKubernetesHost(*in.KubernetesHost, "kubernetesHost")
		if err != nil {
			return out, err
		}
		host = normalized
	}
	caCertificate, err := trimmedWithin(in.CaCertificate, 10240, "caCertificate")
	if err != nil {
		return out, err
	}
	tokenReviewerJwt, err := trimmedWithin(in.TokenReviewerJwt, 8192, "tokenReviewerJwt")
	if err != nil {
		return out, err
	}
	mode := resourceauthmodels.TokenReviewModeAPI
	if in.TokenReviewMode != nil {
		mode = resourceauthmodels.KubernetesTokenReviewMode(*in.TokenReviewMode)
		if mode != resourceauthmodels.TokenReviewModeAPI && mode != resourceauthmodels.TokenReviewModeGateway {
			return out, errutil.Issues(errutil.InvalidEnum([]string{"api", "gateway"}, *in.TokenReviewMode, "authMethod", "tokenReviewMode"))
		}
	}
	gatewayID, err := optionalUUID(in.GatewayID, "gatewayId")
	if err != nil {
		return out, err
	}
	gatewayPoolID, err := optionalUUID(in.GatewayPoolID, "gatewayPoolId")
	if err != nil {
		return out, err
	}
	var namespaces, names string
	if in.AllowedNamespaces != nil {
		if namespaces, err = resourceauthhandler.ValidateAllowedNamespaces(*in.AllowedNamespaces, "allowedNamespaces"); err != nil {
			return out, err
		}
	}
	if in.AllowedNames != nil {
		if names, err = resourceauthhandler.ValidateAllowedNames(*in.AllowedNames, "allowedNames"); err != nil {
			return out, err
		}
	}
	audience := ""
	if trimmed, err := trimmedWithin(in.AllowedAudience, 255, "allowedAudience"); err != nil {
		return out, err
	} else if trimmed != nil {
		audience = *trimmed
	}
	verifyTLS := true
	if in.VerifyTLSCertificate != nil {
		verifyTLS = *in.VerifyTLSCertificate
	}

	var issues []errutil.Issue
	refine := func(ok bool, field, message string) {
		if !ok {
			issues = append(issues, errutil.Custom(message, "authMethod", field))
		}
	}
	gatewayMode := mode == resourceauthmodels.TokenReviewModeGateway
	refine(strings.TrimSpace(namespaces) != "" || strings.TrimSpace(names) != "", "allowedNamespaces", "At least one of allowedNamespaces or allowedNames must be set")
	refine(gatewayID == "" || gatewayPoolID == "", "gatewayPoolId", "Select either a gateway or a gateway pool to review tokens, not both")
	refine(!gatewayMode || gatewayID != "", "gatewayId", "Gateway review mode requires a specific gateway to perform the review")
	// The selected gateway attests every login in this mode, and pool membership can change later
	// under a different permission.
	refine(!gatewayMode || gatewayPoolID == "", "gatewayPoolId", "A gateway pool cannot perform the review, because its membership can change after this is saved. Select a specific gateway.")
	refine(!gatewayMode || host == "", "kubernetesHost", "A Kubernetes host does not apply when the gateway performs the review. Remove it.")
	refine(gatewayMode || host != "", "kubernetesHost", "A Kubernetes host is required unless the review mode is Gateway as Reviewer")
	if len(issues) > 0 {
		return out, &errutil.ValidationError{Issues: issues}
	}

	return resourceauth.SetMethodInput{
		Method: resourceauthmodels.MethodKubernetes,
		Kubernetes: &resourceauth.KubernetesInput{
			KubernetesDestinationInput: resourceauth.KubernetesDestinationInput{
				KubernetesHost:       host,
				CaCertificate:        caCertificate,
				TokenReviewerJwt:     tokenReviewerJwt,
				VerifyTLSCertificate: verifyTLS,
				TokenReviewMode:      mode,
				GatewayV2ID:          gatewayID,
				GatewayPoolID:        gatewayPoolID,
			},
			AllowedNamespaces: namespaces,
			AllowedNames:      names,
			AllowedAudience:   audience,
		},
	}, nil
}
