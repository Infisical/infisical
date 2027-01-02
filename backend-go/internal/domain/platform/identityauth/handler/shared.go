// Package handler exposes the machine identity auth methods over HTTP, mounted at /api/v1/auth.
// Spec: backend/src/domains/platform/machine-identities/ce/router.
package handler

import (
	"context"
	"errors"
	"net/http"
	"strings"

	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	mi "github.com/infisical/api/internal/domain/platform/machineidentities/models"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/reqctx"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/iputil"
)

// IdentityLoginLimit is the rate-limit bucket of every login route (identityLoginLimit).
const IdentityLoginLimit route.RateLimit = "identityLogin"

const ttlExceedsMaxTTLMessage = "Access Token TTL cannot be greater than Access Token Max TTL."

const (
	telemetryAttached = "Machine Identity Auth Method Attached"
	telemetryUpdated  = "Machine Identity Auth Method Updated"
	telemetryRevoked  = "Machine Identity Auth Method Revoked"
)

// Recorder writes an audit log for the acting identity; it never fails the request.
type Recorder interface {
	Record(ctx context.Context, actor *auth.Identity, in *auditlog.RecordInput)
}

// LoginIdentity is the identity a login audit is recorded as, on its own organization.
type LoginIdentity struct {
	IdentityID string
	Name       string
	OrgID      string
}

// LoginAuditor records the audit log of a login, which has no authenticated actor. A failed
// audit never fails the login.
type LoginAuditor interface {
	RecordLogin(ctx context.Context, identity LoginIdentity, event auditlog.Event)
}

// Telemetry records a product analytics event for the request's actor.
type Telemetry interface {
	Record(ctx context.Context, event, organizationID string, properties map[string]any)
	RecordLogin(ctx context.Context, identityID, organizationID string, method auth.IdentityAuthMethod)
}

// LoginLimiter is the per-identity login rate limit, checked before the login runs.
type LoginLimiter interface {
	Check(w http.ResponseWriter, r *http.Request, identityID string) error
}

type Deps struct {
	Service      *service.Service
	Recorder     Recorder
	LoginAuditor LoginAuditor
	Telemetry    Telemetry
	LoginLimiter LoginLimiter
	// ClientCertificateHeaders is where TLS Certificate Auth reads the client certificate.
	ClientCertificateHeaders ClientCertificateHeaders
}

type Handler struct {
	svc               *service.Service
	recorder          Recorder
	loginAuditor      LoginAuditor
	telemetry         Telemetry
	loginLimiter      LoginLimiter
	clientCertHeaders ClientCertificateHeaders
}

func New(deps Deps) *Handler {
	return &Handler{
		svc: deps.Service, recorder: deps.Recorder, loginAuditor: deps.LoginAuditor,
		telemetry: deps.Telemetry, loginLimiter: deps.LoginLimiter,
		clientCertHeaders: deps.ClientCertificateHeaders,
	}
}

func (h *Handler) Register(r *route.Router) {
	h.registerAWS(r)
	h.registerGCP(r)
	h.registerAzure(r)
	h.registerAliCloud(r)
	h.registerOCI(r)
	h.registerJWT(r)
	h.registerOIDC(r)
	h.registerKubernetes(r)
	h.registerLDAP(r)
	h.registerTLSCert(r)
	h.registerSPIFFE(r)
}

// tokenRes is the body of every route that issues an identity access token.
type tokenRes struct {
	AccessToken       string `json:"accessToken"`
	ExpiresIn         int64  `json:"expiresIn"`
	AccessTokenMaxTTL int64  `json:"accessTokenMaxTTL"`
	TokenType         string `json:"tokenType"`
}

type trustedIPInput struct {
	IPAddress string `json:"ipAddress" validate:"max=64"`
}

var defaultTrustedIPs = []string{"0.0.0.0/0", "::/0"}

// trustedIPs returns nil when the request left the list out.
func trustedIPs(in *[]trustedIPInput) []string {
	if in == nil {
		return nil
	}
	ips := make([]string, 0, len(*in))
	for _, ip := range *in {
		ips = append(ips, strings.TrimSpace(ip.IPAddress))
	}
	return ips
}

func validateTrustedIPs(in *[]trustedIPInput) error {
	if in == nil {
		return nil
	}
	if len(*in) < 1 {
		return errutil.Invalid("Array must contain at least 1 element(s)", "accessTokenTrustedIps")
	}
	if len(*in) > 1000 {
		return errutil.Invalid("Array must contain at most 1000 element(s)", "accessTokenTrustedIps")
	}
	return nil
}

func validateTTLWithinMax(ttl, maxTTL int64) error {
	if maxTTL != 0 && ttl > maxTTL {
		return errutil.Invalid(ttlExceedsMaxTTLMessage)
	}
	return nil
}

// An update may send either TTL alone; the service checks the pair against the stored config.
func validateOptionalTTLWithinMax(ttl, maxTTL *int64) error {
	if ttl != nil && maxTTL != nil && *ttl != 0 && *maxTTL != 0 && *ttl > *maxTTL {
		return errutil.Invalid(ttlExceedsMaxTTLMessage)
	}
	return nil
}

func orDefault(v *int64, def int64) *int64 {
	if v == nil {
		return &def
	}
	return v
}

func trimmed(v *string) *string {
	if v == nil {
		return nil
	}
	t := strings.TrimSpace(*v)
	return &t
}

// auditTrustedIPs is how the audit log spells a config's trusted IPs.
func auditTrustedIPs(ips []iputil.TrustedIP) []iputil.TrustedIP {
	if ips == nil {
		return []iputil.TrustedIP{}
	}
	return ips
}

func loginClient(ctx context.Context) service.LoginClient {
	client := reqctx.ClientFrom(ctx)
	return service.LoginClient{IPAddress: client.IP, UserAgent: client.UserAgent}
}

// checkLoginLimit applies the per-identity limit (server.identityLoginRateLimit).
func (h *Handler) checkLoginLimit(ctx context.Context, identityID string) error {
	if h.loginLimiter == nil {
		return nil
	}
	return h.loginLimiter.Check(route.ResponseWriter(ctx), route.Request(ctx), identityID)
}

type failedLoginMetadata struct {
	IdentityID string `json:"identityId"`
	ReasonCode string `json:"reasonCode"`
	Message    string `json:"message"`
}

func (h *Handler) auditLogin(ctx context.Context, identity *mi.Identity, eventType auditlog.EventType, metadata any) {
	h.loginAuditor.RecordLogin(ctx,
		LoginIdentity{IdentityID: identity.ID().String(), Name: identity.Name(), OrgID: identity.OrgID().String()},
		auditlog.Event{Type: eventType, Metadata: metadata})
}

// auditRefusedLogin audits only a refusal that names the identity and its organization; the rest
// have no organization to record it in.
func (h *Handler) auditRefusedLogin(ctx context.Context, err error, eventType auditlog.EventType) {
	var refused *errutil.Error
	if !errors.As(err, &refused) || refused.Status != http.StatusUnauthorized {
		return
	}
	details, ok := refused.Details.(mi.LoginRefusalDetails)
	if !ok || details.OrgID == "" || details.IdentityID == "" || details.IdentityName == "" {
		return
	}
	h.loginAuditor.RecordLogin(ctx,
		LoginIdentity{IdentityID: details.IdentityID, Name: details.IdentityName, OrgID: details.OrgID},
		auditlog.Event{Type: eventType, Metadata: failedLoginMetadata{
			IdentityID: details.IdentityID, ReasonCode: details.ReasonCode, Message: refused.Message,
		}})
}

func (h *Handler) recordMethodTelemetry(ctx context.Context, event, identityID, orgID string, method auth.IdentityAuthMethod) {
	h.telemetry.Record(ctx, event, orgID, map[string]any{"identityId": identityID, "orgId": orgID, "authMethod": string(method)})
}
