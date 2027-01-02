package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"regexp"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/iputil"
)

// kubernetesAuthStoredRes is the wire shape without the CA certificate and the reviewer JWT
// fields (the revoke response).
type kubernetesAuthStoredRes struct {
	ID                                uuid.UUID          `json:"id"`
	AccessTokenTTL                    int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL                 int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit           int64              `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs             []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	CreatedAt                         time.Time          `json:"createdAt"`
	UpdatedAt                         time.Time          `json:"updatedAt"`
	TokenReviewMode                   string             `json:"tokenReviewMode"`
	IdentityID                        uuid.UUID          `json:"identityId"`
	KubernetesHost                    *string            `json:"kubernetesHost"`
	AllowedNamespaces                 string             `json:"allowedNamespaces"`
	AllowedNames                      string             `json:"allowedNames"`
	AllowedAudience                   string             `json:"allowedAudience"`
	GatewayPoolID                     *uuid.UUID         `json:"gatewayPoolId"`
	VerifyTLSCertificate              bool               `json:"verifyTlsCertificate"`
	TemplateID                        *uuid.UUID         `json:"templateId"`
	IsTokenReviewerJwtTemplateSourced bool               `json:"isTokenReviewerJwtTemplateSourced"`
	GatewayID                         *uuid.UUID         `json:"gatewayId"`
}

// kubernetesAuthRes never returns the reviewer JWT: tokenReviewerJwt is always empty and
// hasTokenReviewerJwt says whether one is stored.
type kubernetesAuthRes struct {
	kubernetesAuthStoredRes
	CACert              string `json:"caCert"`
	TokenReviewerJwt    string `json:"tokenReviewerJwt"`
	HasTokenReviewerJwt bool   `json:"hasTokenReviewerJwt"`
}

func toKubernetesAuthStoredRes(a *models.KubernetesAuth) kubernetesAuthStoredRes {
	rec := a.Record()
	return kubernetesAuthStoredRes{
		ID: rec.ID, AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs),
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, TokenReviewMode: rec.TokenReviewMode, IdentityID: rec.IdentityID,
		KubernetesHost: rec.KubernetesHost, AllowedNamespaces: rec.AllowedNamespaces, AllowedNames: rec.AllowedNames,
		AllowedAudience: rec.AllowedAudience, GatewayPoolID: rec.GatewayPoolID, VerifyTLSCertificate: rec.VerifyTLSCertificate,
		TemplateID: rec.TemplateID, IsTokenReviewerJwtTemplateSourced: rec.ReviewerJWTFromTemplate, GatewayID: rec.GatewayID,
	}
}

func toKubernetesAuthRes(config *service.KubernetesConfig) kubernetesAuthRes {
	return kubernetesAuthRes{
		kubernetesAuthStoredRes: toKubernetesAuthStoredRes(config.Auth), CACert: config.CACert,
		HasTokenReviewerJwt: config.Auth.HasTokenReviewerJWT(),
	}
}

type kubernetesConfigAudit struct {
	IdentityID              string             `json:"identityId"`
	TemplateID              *uuid.UUID         `json:"templateId"`
	KubernetesHost          string             `json:"kubernetesHost"`
	AllowedNamespaces       string             `json:"allowedNamespaces"`
	AllowedNames            string             `json:"allowedNames"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
}

func kubernetesConfigMetadata(config *service.KubernetesConfig) kubernetesConfigAudit {
	res := toKubernetesAuthStoredRes(config.Auth)
	return kubernetesConfigAudit{
		IdentityID: res.IdentityID.String(), TemplateID: res.TemplateID, KubernetesHost: config.Auth.KubernetesHost(),
		AllowedNamespaces: res.AllowedNamespaces, AllowedNames: res.AllowedNames, AccessTokenTTL: res.AccessTokenTTL,
		AccessTokenMaxTTL: res.AccessTokenMaxTTL, AccessTokenTrustedIPs: res.AccessTokenTrustedIPs,
		AccessTokenNumUsesLimit: res.AccessTokenNumUsesLimit,
	}
}

type (
	kubernetesLoginReq struct {
		Body struct {
			IdentityID       string  `json:"identityId" validate:"required" doc:"The ID of the machine identity to login."`
			JWT              string  `json:"jwt" validate:"required"`
			OrganizationSlug *string `json:"organizationSlug" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
		}
	}

	kubernetesGetReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to retrieve the auth method for."`
	}

	kubernetesRevokeReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to revoke the auth method for."`
	}

	// kubernetesConnectionBody are the connection settings both write routes take. The raw
	// fields tell an explicit null from an omitted field.
	kubernetesConnectionBody struct {
		KubernetesHost       json.RawMessage `json:"kubernetesHost" doc:"The host string, host:port pair, or URL to the base of the Kubernetes API server."`
		CACert               *string         `json:"caCert" doc:"The PEM-encoded CA certificate used to validate the Kubernetes API server's TLS certificate. Required when verifyTlsCertificate is true."`
		VerifyTLSCertificate *bool           `json:"verifyTlsCertificate" doc:"Whether to verify the Kubernetes API server's TLS certificate against the configured CA certificate."`
		TokenReviewerJwt     json.RawMessage `json:"tokenReviewerJwt" doc:"Optional JWT token for accessing Kubernetes TokenReview API. If omitted, the client's own JWT will be used instead, which requires the client to have the system:auth-delegator ClusterRole binding."`
		TokenReviewMode      *string         `json:"tokenReviewMode" validate:"omitempty,oneof=api gateway" enum:"api,gateway" doc:"The mode to use for token review. Must be one of: 'api', 'gateway'. If gateway is selected, the gateway must be deployed in Kubernetes, and the gateway must have the system:auth-delegator ClusterRole binding."`
		AllowedAudience      *string         `json:"allowedAudience" doc:"The optional audience claim that the service account JWT token must have to authenticate with Infisical."`
		GatewayID            json.RawMessage `json:"gatewayId" doc:"The ID of the gateway to use when performing kubernetes API requests."`
		GatewayPoolID        json.RawMessage `json:"gatewayPoolId"`
	}

	kubernetesAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to attach the configuration onto."`
		Body       struct {
			TemplateID *string `json:"templateId" validate:"omitempty,uuid" doc:"The ID of the Kubernetes auth template to source connection settings from. When provided, the host, CA certificate, token reviewer JWT, token review mode, gateway, and allowed audience are taken from the template and cannot be set individually."`
			kubernetesConnectionBody
			AllowedNamespaces       *string           `json:"allowedNamespaces" validate:"required" doc:"The comma-separated list of trusted namespaces that service accounts must belong to authenticate with Infisical."`
			AllowedNames            *string           `json:"allowedNames" validate:"required" doc:"The comma-separated list of trusted service account names that can authenticate with Infisical."`
			AccessTokenTrustedIPs   *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		}
	}

	kubernetesUpdateReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update the auth method for."`
		Body       struct {
			TemplateID json.RawMessage `json:"templateId" doc:"The ID of the Kubernetes auth template to link. While linked, connection settings are managed by the template and cannot be set individually. Pass null to unlink the template; the settings copied from it are kept."`
			kubernetesConnectionBody
			AllowedNamespaces       *string           `json:"allowedNamespaces" doc:"The new comma-separated list of trusted namespaces that service accounts must belong to authenticate with Infisical."`
			AllowedNames            *string           `json:"allowedNames" doc:"The new comma-separated list of trusted service account names that can authenticate with Infisical."`
			AccessTokenTrustedIPs   *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The new IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The new lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The new maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The new maximum number of times that an access token can be used."`
		}
	}

	kubernetesAuthEnvelope struct {
		IdentityKubernetesAuth kubernetesAuthRes `json:"identityKubernetesAuth"`
	}

	kubernetesAuthStoredEnvelope struct {
		IdentityKubernetesAuth kubernetesAuthStoredRes `json:"identityKubernetesAuth"`
	}
)

// kubernetesConnection is a request's connection settings, parsed. The set flags are true for
// a field the request sent, null included.
type kubernetesConnection struct {
	hostSet, reviewerJWTSet, gatewaySet, poolSet bool
	host, caCert, reviewerJWT, mode, audience    *string
	verifyTLS                                    *bool
	gatewayID, gatewayPoolID                     *uuid.UUID
}

var kubernetesHostChars = regexp.MustCompile(`^[A-Za-z0-9:./-]+$`)

// optionalString reads a nullable string field: sent is false when it was left out, and value
// is nil for an explicit null.
func optionalString(raw json.RawMessage, field string) (value *string, sent bool, err error) {
	switch strings.TrimSpace(string(raw)) {
	case "":
		return nil, false, nil
	case "null":
		return nil, true, nil
	}
	var text string
	if json.Unmarshal(raw, &text) != nil {
		return nil, false, errutil.Invalid("Expected string", field)
	}
	text = strings.TrimSpace(text)
	return &text, true, nil
}

func optionalUUID(raw json.RawMessage, field string) (value *uuid.UUID, sent bool, err error) {
	text, sent, err := optionalString(raw, field)
	if err != nil || text == nil {
		return nil, sent, err
	}
	id, parseErr := uuid.Parse(*text)
	if parseErr != nil {
		return nil, false, errutil.Invalid("Invalid uuid", field)
	}
	return &id, true, nil
}

func (b *kubernetesConnectionBody) parse() (*kubernetesConnection, error) {
	conn := &kubernetesConnection{caCert: trimmed(b.CACert), mode: b.TokenReviewMode, audience: trimmed(b.AllowedAudience), verifyTLS: b.VerifyTLSCertificate}
	var err error
	if conn.host, conn.hostSet, err = optionalString(b.KubernetesHost, "kubernetesHost"); err != nil {
		return nil, err
	}
	if conn.host != nil {
		switch {
		case *conn.host == "":
			return nil, issue("too_small", "String must contain at least 1 character(s)", "kubernetesHost")
		case len(*conn.host) > 255:
			return nil, errutil.Invalid("String must contain at most 255 character(s)", "kubernetesHost")
		case !kubernetesHostChars.MatchString(*conn.host):
			return nil, errutil.Invalid("Kubernetes host must only contain alphabets, numbers, colons, periods, hyphen, and forward slashes.", "kubernetesHost")
		}
	}
	if conn.audience != nil && len(*conn.audience) > 1000 {
		return nil, errutil.Invalid("String must contain at most 1000 character(s)", "allowedAudience")
	}
	if conn.reviewerJWT, conn.reviewerJWTSet, err = optionalString(b.TokenReviewerJwt, "tokenReviewerJwt"); err != nil {
		return nil, err
	}
	if conn.gatewayID, conn.gatewaySet, err = optionalUUID(b.GatewayID, "gatewayId"); err != nil {
		return nil, err
	}
	if conn.gatewayPoolID, conn.poolSet, err = optionalUUID(b.GatewayPoolID, "gatewayPoolId"); err != nil {
		return nil, err
	}
	return conn, nil
}

// rejectTemplateManaged refuses every connection field a request sends while linking a template.
func (c *kubernetesConnection) rejectTemplateManaged() error {
	sent := []struct {
		name string
		sent bool
	}{
		{"kubernetesHost", c.host != nil}, {"caCert", c.caCert != nil}, {"verifyTlsCertificate", c.verifyTLS != nil},
		{"tokenReviewerJwt", c.reviewerJWT != nil}, {"tokenReviewMode", c.mode != nil}, {"allowedAudience", c.audience != nil},
		{"gatewayId", c.gatewayID != nil}, {"gatewayPoolId", c.gatewayPoolID != nil},
	}
	for _, field := range sent {
		if field.sent {
			return errutil.Invalid(field.name+" is managed by the auth template and cannot be provided", field.name)
		}
	}
	return nil
}

func (h *Handler) registerKubernetes(r *route.Router) {
	tags := []string{"Kubernetes Auth"}
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[kubernetesLoginReq, tokenRes]{
		Method:      http.MethodPost,
		Path:        "/kubernetes-auth/login",
		OperationID: "loginWithKubernetesAuth",
		Description: "Login with Kubernetes Auth for machine identity",
		Tags:        tags,
		RateLimit:   IdentityLoginLimit,
		Handler: func(ctx context.Context, req *kubernetesLoginReq) (*tokenRes, error) {
			if err := validateOrganizationSlug(req.Body.OrganizationSlug); err != nil {
				return nil, err
			}
			identityID := strings.TrimSpace(req.Body.IdentityID)
			if err := h.checkLoginLimit(ctx, identityID); err != nil {
				return nil, err
			}
			login, err := h.svc.LoginKubernetes(ctx, service.KubernetesLoginInput{
				IdentityID: identityID, JWT: strings.TrimSpace(req.Body.JWT), OrganizationSlug: req.Body.OrganizationSlug, Client: loginClient(ctx),
			})
			if err != nil {
				h.auditRefusedLogin(ctx, err, auditlog.EventTypeLoginIdentityKubernetesAuthFailed)
				return nil, err
			}
			h.auditLogin(ctx, login.Identity, auditlog.EventTypeLoginIdentityKubernetesAuth, struct {
				IdentityID               string `json:"identityId"`
				IdentityAccessTokenID    string `json:"identityAccessTokenId"`
				IdentityKubernetesAuthID string `json:"identityKubernetesAuthId"`
			}{login.Auth.IdentityID().String(), login.TokenID.String(), login.Auth.ID().String()})
			h.telemetry.RecordLogin(ctx, login.Identity.ID().String(), login.Identity.OrgID().String(), auth.IdentityAuthMethodKubernetes)
			return &tokenRes{
				AccessToken: login.AccessToken, TokenType: "Bearer", ExpiresIn: login.TokenTTL,
				AccessTokenMaxTTL: login.Auth.Record().Policy.MaxTTL,
			}, nil
		},
	})

	route.Register(r, route.Route[kubernetesAttachReq, kubernetesAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/kubernetes-auth/identities/{identityId}",
		OperationID: "attachKubernetesAuth",
		Description: "Attach Kubernetes Auth configuration onto machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *kubernetesAttachReq) error {
			b := &req.Body
			if err := validateTrustedIPs(b.AccessTokenTrustedIPs); err != nil {
				return err
			}
			conn, err := b.parse()
			if err != nil {
				return err
			}
			if b.TemplateID != nil {
				if err := conn.rejectTemplateManaged(); err != nil {
					return err
				}
			} else {
				issues := models.ValidateKubernetesConnection(models.KubernetesConnectionFields{
					TokenReviewMode: models.KubernetesTokenReviewMode(orEmpty(conn.mode)), KubernetesHost: orEmpty(conn.host),
					CACert: orEmpty(conn.caCert), VerifyTLSCertificate: conn.verifyTLS,
					HasGateway: conn.gatewayID != nil, HasGatewayPool: conn.gatewayPoolID != nil,
				})
				if len(issues) > 0 {
					return errutil.Invalid(issues[0].Message, issues[0].Path)
				}
			}
			b.AccessTokenTTL, b.AccessTokenMaxTTL = orDefault(b.AccessTokenTTL, 2592000), orDefault(b.AccessTokenMaxTTL, 2592000)
			return onAccessTokenTTL(validateTTLWithinMax(*b.AccessTokenTTL, *b.AccessTokenMaxTTL))
		},
		Handler: func(ctx context.Context, req *kubernetesAttachReq) (*kubernetesAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			conn, err := b.parse()
			if err != nil {
				return nil, err
			}
			in := service.KubernetesAttachInput{
				IdentityID: strings.TrimSpace(req.IdentityID), KubernetesHost: conn.host, CACert: conn.caCert,
				VerifyTLSCertificate: conn.verifyTLS, TokenReviewerJWT: conn.reviewerJWT, TokenReviewMode: conn.mode,
				AllowedNamespaces: *b.AllowedNamespaces, AllowedNames: *b.AllowedNames, AllowedAudience: conn.audience,
				GatewayID: conn.gatewayID, GatewayPoolID: conn.gatewayPoolID,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: orDefault(b.AccessTokenNumUsesLimit, 0), TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			}
			if in.Policy.TrustedIPs == nil {
				in.Policy.TrustedIPs = defaultTrustedIPs
			}
			if b.TemplateID != nil {
				templateID, err := uuid.Parse(*b.TemplateID)
				if err != nil {
					return nil, errutil.Invalid("Invalid uuid", "templateId")
				}
				in.TemplateID = &templateID
			}
			config, err := h.svc.AttachKubernetes(ctx, actor, &in)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeAddIdentityKubernetesAuth, Metadata: kubernetesConfigMetadata(config),
			}})
			h.recordMethodTelemetry(ctx, telemetryAttached, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodKubernetes)
			return &kubernetesAuthEnvelope{IdentityKubernetesAuth: toKubernetesAuthRes(config)}, nil
		},
	})

	route.Register(r, route.Route[kubernetesUpdateReq, kubernetesAuthEnvelope]{
		Method:      http.MethodPatch,
		Path:        "/kubernetes-auth/identities/{identityId}",
		OperationID: "updateKubernetesAuth",
		Description: "Update Kubernetes Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *kubernetesUpdateReq) error {
			b := &req.Body
			if err := validateTrustedIPs(b.AccessTokenTrustedIPs); err != nil {
				return err
			}
			conn, err := b.parse()
			if err != nil {
				return err
			}
			templateID, _, err := optionalUUID(b.TemplateID, "templateId")
			if err != nil {
				return err
			}
			if templateID != nil {
				if err := conn.rejectTemplateManaged(); err != nil {
					return err
				}
			} else {
				if orEmpty(conn.mode) == string(models.KubernetesReviewGateway) && conn.gatewayID == nil && conn.gatewayPoolID == nil {
					return errutil.Invalid(models.KubernetesGatewayRequiredMessage, "gatewayId")
				}
				if conn.gatewayID != nil && conn.gatewayPoolID != nil {
					return errutil.Invalid(models.KubernetesGatewayConflictMessage, "gatewayPoolId")
				}
			}
			return onAccessTokenTTL(validateOptionalTTLWithinMax(b.AccessTokenTTL, b.AccessTokenMaxTTL))
		},
		Handler: func(ctx context.Context, req *kubernetesUpdateReq) (*kubernetesAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			conn, err := b.parse()
			if err != nil {
				return nil, err
			}
			templateID, templateSent, err := optionalUUID(b.TemplateID, "templateId")
			if err != nil {
				return nil, err
			}
			in := service.KubernetesUpdateInput{
				IdentityID: strings.TrimSpace(req.IdentityID), TemplateID: templateID, UnlinkTemplate: templateSent && templateID == nil,
				SetKubernetesHost: conn.hostSet, KubernetesHost: conn.host, CACert: conn.caCert, VerifyTLSCertificate: conn.verifyTLS,
				TokenReviewerJWT: conn.reviewerJWT, RemoveTokenReviewerJWT: conn.reviewerJWTSet && conn.reviewerJWT == nil,
				TokenReviewMode: conn.mode, AllowedNamespaces: b.AllowedNamespaces, AllowedNames: b.AllowedNames, AllowedAudience: conn.audience,
				SetGateway: conn.gatewaySet, GatewayID: conn.gatewayID, SetGatewayPool: conn.poolSet, GatewayPoolID: conn.gatewayPoolID,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: b.AccessTokenNumUsesLimit, TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			}
			config, err := h.svc.UpdateKubernetes(ctx, actor, &in)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateIdentityKubenetesAuth, Metadata: kubernetesConfigMetadata(config),
			}})
			h.recordMethodTelemetry(ctx, telemetryUpdated, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodKubernetes)
			return &kubernetesAuthEnvelope{IdentityKubernetesAuth: toKubernetesAuthRes(config)}, nil
		},
	})

	route.Register(r, route.Route[kubernetesGetReq, kubernetesAuthEnvelope]{
		Method:      http.MethodGet,
		Path:        "/kubernetes-auth/identities/{identityId}",
		OperationID: "getKubernetesAuth",
		Description: "Retrieve Kubernetes Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *kubernetesGetReq) (*kubernetesAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.GetKubernetes(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeGetIdentityKubernetesAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			return &kubernetesAuthEnvelope{IdentityKubernetesAuth: toKubernetesAuthRes(config)}, nil
		},
	})

	route.Register(r, route.Route[kubernetesRevokeReq, kubernetesAuthStoredEnvelope]{
		Method:      http.MethodDelete,
		Path:        "/kubernetes-auth/identities/{identityId}",
		OperationID: "deleteKubernetesAuth",
		Description: "Delete Kubernetes Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *kubernetesRevokeReq) (*kubernetesAuthStoredEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.RevokeKubernetes(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeRevokeIdentityKubernetesAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			h.recordMethodTelemetry(ctx, telemetryRevoked, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodKubernetes)
			return &kubernetesAuthStoredEnvelope{IdentityKubernetesAuth: toKubernetesAuthStoredRes(config.Auth)}, nil
		},
	})
}
