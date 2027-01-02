package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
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

// maxAuditedOIDCClaimsBytes bounds the token claims a login audit log records.
const maxAuditedOIDCClaimsBytes = 32_768

// oidcAuthStoredRes is the wire shape without the CA certificate (the revoke response).
type oidcAuthStoredRes struct {
	ID                      uuid.UUID          `json:"id"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	IdentityID              uuid.UUID          `json:"identityId"`
	OIDCDiscoveryURL        string             `json:"oidcDiscoveryUrl"`
	BoundIssuer             string             `json:"boundIssuer"`
	BoundAudiences          string             `json:"boundAudiences"`
	BoundClaims             map[string]string  `json:"boundClaims"`
	ClaimMetadataMapping    map[string]string  `json:"claimMetadataMapping"`
	BoundSubject            *string            `json:"boundSubject"`
	TemplateID              *uuid.UUID         `json:"templateId"`
	CreatedAt               time.Time          `json:"createdAt"`
	UpdatedAt               time.Time          `json:"updatedAt"`
}

type oidcAuthRes struct {
	oidcAuthStoredRes
	CACert string `json:"caCert"`
}

func toOIDCAuthStoredRes(a *models.OIDCAuth) oidcAuthStoredRes {
	rec := a.Record()
	return oidcAuthStoredRes{
		ID: rec.ID, AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs),
		IdentityID: rec.IdentityID, OIDCDiscoveryURL: rec.DiscoveryURL, BoundIssuer: rec.BoundIssuer,
		BoundAudiences: rec.BoundAudiences, BoundClaims: rec.BoundClaims, ClaimMetadataMapping: rec.ClaimMetadataMapping,
		BoundSubject: rec.BoundSubject, TemplateID: rec.TemplateID, CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt,
	}
}

func toOIDCAuthRes(config *service.OIDCConfig) oidcAuthRes {
	return oidcAuthRes{oidcAuthStoredRes: toOIDCAuthStoredRes(config.Auth), CACert: config.CACert}
}

type oidcConfigAudit struct {
	IdentityID              string             `json:"identityId"`
	TemplateID              *uuid.UUID         `json:"templateId"`
	TemplateName            string             `json:"templateName,omitempty"`
	OIDCDiscoveryURL        string             `json:"oidcDiscoveryUrl"`
	CACert                  string             `json:"caCert"`
	BoundIssuer             string             `json:"boundIssuer"`
	BoundAudiences          string             `json:"boundAudiences"`
	BoundClaims             map[string]string  `json:"boundClaims"`
	ClaimMetadataMapping    map[string]string  `json:"claimMetadataMapping"`
	BoundSubject            *string            `json:"boundSubject"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
}

func oidcConfigMetadata(config *service.OIDCConfig) oidcConfigAudit {
	res := toOIDCAuthRes(config)
	return oidcConfigAudit{
		IdentityID: res.IdentityID.String(), TemplateID: res.TemplateID, TemplateName: config.TemplateName,
		OIDCDiscoveryURL: res.OIDCDiscoveryURL, CACert: res.CACert, BoundIssuer: res.BoundIssuer,
		BoundAudiences: res.BoundAudiences, BoundClaims: res.BoundClaims, ClaimMetadataMapping: res.ClaimMetadataMapping,
		BoundSubject: res.BoundSubject, AccessTokenTTL: res.AccessTokenTTL, AccessTokenMaxTTL: res.AccessTokenMaxTTL,
		AccessTokenTrustedIPs: res.AccessTokenTrustedIPs, AccessTokenNumUsesLimit: res.AccessTokenNumUsesLimit,
	}
}

// auditedOIDCClaims are the claims a login audit log records, or a notice when they are too large.
func auditedOIDCClaims(claims map[string]any) any {
	if encoded, err := json.Marshal(claims); err == nil && len(encoded) < maxAuditedOIDCClaimsBytes {
		return claims
	}
	return map[string]string{"payload": "Error: Payload exceeds 32KB, provided oidc claim not recorded in audit log."}
}

type (
	oidcLoginReq struct {
		Body struct {
			IdentityID       string  `json:"identityId" validate:"required" doc:"The ID of the machine identity to login."`
			JWT              string  `json:"jwt" validate:"required"`
			OrganizationSlug *string `json:"organizationSlug" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
		}
	}

	oidcGetReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to retrieve the auth method for."`
	}

	oidcRevokeReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to revoke the auth method for."`
	}

	oidcAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to attach the configuration onto."`
		Body       struct {
			TemplateID              *string            `json:"templateId" validate:"omitempty,uuid" doc:"The ID of the OIDC auth template to source identity provider settings from. When provided, the OIDC discovery URL, issuer, audiences, and CA certificate are taken from the template and cannot be set individually."`
			OIDCDiscoveryURL        *string            `json:"oidcDiscoveryUrl" doc:"The URL used to retrieve the OpenID Connect configuration from the identity provider."`
			CACert                  *string            `json:"caCert" doc:"The PEM-encoded CA cert for establishing secure communication with the Identity Provider endpoints."`
			BoundIssuer             *string            `json:"boundIssuer" validate:"omitempty,min=1,max=255" doc:"The unique identifier of the identity provider issuing the JWT."`
			BoundAudiences          *string            `json:"boundAudiences" doc:"The list of intended recipients."`
			BoundClaims             *map[string]string `json:"boundClaims" validate:"required" doc:"The attributes that should be present in the JWT for it to be valid."`
			ClaimMetadataMapping    *map[string]string `json:"claimMetadataMapping" doc:"The attributes that should be present in the permission metadata from the JWT."`
			BoundSubject            *string            `json:"boundSubject" validate:"omitempty,max=255" doc:"The expected principal that is the subject of the JWT."`
			AccessTokenTrustedIPs   *[]trustedIPInput  `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64             `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64             `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64             `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		}
	}

	oidcUpdateReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update the auth method for."`
		Body       struct {
			// TemplateID tells an explicit null (unlink) from an omitted field.
			TemplateID              json.RawMessage    `json:"templateId" doc:"The ID of the OIDC auth template to link. While linked, identity provider settings are managed by the template and cannot be set individually. Pass null to unlink the template; the settings copied from it are kept."`
			OIDCDiscoveryURL        *string            `json:"oidcDiscoveryUrl" doc:"The new URL used to retrieve the OpenID Connect configuration from the identity provider."`
			CACert                  *string            `json:"caCert" doc:"The new PEM-encoded CA cert for establishing secure communication with the Identity Provider endpoints."`
			BoundIssuer             *string            `json:"boundIssuer" validate:"omitempty,min=1,max=255" doc:"The new unique identifier of the identity provider issuing the JWT."`
			BoundAudiences          *string            `json:"boundAudiences" doc:"The new list of intended recipients."`
			BoundClaims             *map[string]string `json:"boundClaims" doc:"The new attributes that should be present in the JWT for it to be valid."`
			ClaimMetadataMapping    *map[string]string `json:"claimMetadataMapping" doc:"The new attributes that should be present in the permission metadata from the JWT."`
			BoundSubject            *string            `json:"boundSubject" validate:"omitempty,max=255" doc:"The new expected principal that is the subject of the JWT."`
			AccessTokenTrustedIPs   *[]trustedIPInput  `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The new IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64             `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The new lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64             `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The new maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64             `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The new maximum number of times that an access token can be used."`
		}
	}

	oidcAuthEnvelope struct {
		IdentityOIDCAuth oidcAuthRes `json:"identityOidcAuth"`
	}

	oidcAuthStoredEnvelope struct {
		IdentityOIDCAuth oidcAuthStoredRes `json:"identityOidcAuth"`
	}
)

// oidcProviderFields are the settings a linked auth template owns.
type oidcProviderFields struct {
	DiscoveryURL, CACert, BoundIssuer, BoundAudiences *string
}

// validate trims and bounds the fields; with a template linked in this request, none may be sent.
func (f *oidcProviderFields) validate(linkingTemplate bool) error {
	if linkingTemplate {
		sent := []struct {
			name  string
			value *string
		}{{"oidcDiscoveryUrl", f.DiscoveryURL}, {"boundIssuer", f.BoundIssuer}, {"boundAudiences", f.BoundAudiences}, {"caCert", f.CACert}}
		for _, field := range sent {
			if field.value != nil {
				return errutil.Invalid(field.name+" is managed by the auth template and cannot be provided", field.name)
			}
		}
		return nil
	}
	if f.DiscoveryURL != nil {
		if parsed, err := url.Parse(*f.DiscoveryURL); err != nil || parsed.Scheme == "" || *f.DiscoveryURL == "" {
			return issue("invalid_string", "Invalid url", "oidcDiscoveryUrl")
		}
	}
	f.CACert = trimmed(f.CACert)
	audiences, err := boundField(f.BoundAudiences, "boundAudiences")
	if err != nil {
		return err
	}
	if audiences != nil {
		formatted := models.FormatPolicyValues(*audiences)
		audiences = &formatted
	}
	f.BoundAudiences = audiences
	return nil
}

func optionalBoundClaims(claims *map[string]string) (map[string]string, error) { //nolint:gocritic // nil tells a field left out from an empty map
	if claims == nil {
		return nil, nil
	}
	return validateBoundClaims(*claims)
}

func (h *Handler) registerOIDC(r *route.Router) {
	tags := []string{"OIDC Auth"}
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[oidcLoginReq, tokenRes]{
		Method:      http.MethodPost,
		Path:        "/oidc-auth/login",
		OperationID: "loginWithOidcAuth",
		Description: "Login with OIDC Auth for machine identity",
		Tags:        tags,
		RateLimit:   IdentityLoginLimit,
		Handler: func(ctx context.Context, req *oidcLoginReq) (*tokenRes, error) {
			if err := validateOrganizationSlug(req.Body.OrganizationSlug); err != nil {
				return nil, err
			}
			identityID := strings.TrimSpace(req.Body.IdentityID)
			if err := h.checkLoginLimit(ctx, identityID); err != nil {
				return nil, err
			}
			login, err := h.svc.LoginOIDC(ctx, service.OIDCLoginInput{
				IdentityID: identityID, JWT: strings.TrimSpace(req.Body.JWT), OrganizationSlug: req.Body.OrganizationSlug, Client: loginClient(ctx),
			})
			if err != nil {
				h.auditRefusedLogin(ctx, err, auditlog.EventTypeLoginIdentityOidcAuthFailed)
				return nil, err
			}
			h.auditLogin(ctx, login.Identity, auditlog.EventTypeLoginIdentityOidcAuth, struct {
				IdentityID            string `json:"identityId"`
				IdentityAccessTokenID string `json:"identityAccessTokenId"`
				IdentityOIDCAuthID    string `json:"identityOidcAuthId"`
				OIDCClaimsReceived    any    `json:"oidcClaimsReceived"`
			}{login.Auth.IdentityID().String(), login.TokenID.String(), login.Auth.ID().String(), auditedOIDCClaims(login.Claims)})
			h.telemetry.RecordLogin(ctx, login.Identity.ID().String(), login.Identity.OrgID().String(), auth.IdentityAuthMethodOIDC)
			return &tokenRes{
				AccessToken: login.AccessToken, TokenType: "Bearer", ExpiresIn: login.TokenTTL,
				AccessTokenMaxTTL: login.Auth.Record().Policy.MaxTTL,
			}, nil
		},
	})

	route.Register(r, route.Route[oidcAttachReq, oidcAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/oidc-auth/identities/{identityId}",
		OperationID: "attachOidcAuth",
		Description: "Attach OIDC Auth configuration onto machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *oidcAttachReq) error {
			b := &req.Body
			if err := validateTrustedIPs(b.AccessTokenTrustedIPs); err != nil {
				return err
			}
			if b.TemplateID != nil {
				if orEmpty(b.BoundSubject) == "" && len(*b.BoundClaims) == 0 {
					return errutil.Invalid(models.OIDCTemplateBindingRequiredMessage, "boundSubject")
				}
			} else {
				if b.OIDCDiscoveryURL == nil {
					return errutil.Invalid("OIDC discovery URL is required when not using an auth template", "oidcDiscoveryUrl")
				}
				if b.BoundIssuer == nil {
					return errutil.Invalid("Issuer is required when not using an auth template", "boundIssuer")
				}
			}
			b.AccessTokenTTL, b.AccessTokenMaxTTL = orDefault(b.AccessTokenTTL, 2592000), orDefault(b.AccessTokenMaxTTL, 2592000)
			return onAccessTokenTTL(validateTTLWithinMax(*b.AccessTokenTTL, *b.AccessTokenMaxTTL))
		},
		Handler: func(ctx context.Context, req *oidcAttachReq) (*oidcAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			provider := oidcProviderFields{DiscoveryURL: b.OIDCDiscoveryURL, CACert: b.CACert, BoundIssuer: b.BoundIssuer, BoundAudiences: b.BoundAudiences}
			if err := provider.validate(b.TemplateID != nil); err != nil {
				return nil, err
			}
			in := service.OIDCAttachInput{
				IdentityID:   strings.TrimSpace(req.IdentityID),
				DiscoveryURL: provider.DiscoveryURL, CACert: provider.CACert, BoundIssuer: provider.BoundIssuer, BoundAudiences: provider.BoundAudiences,
				BoundSubject: orEmpty(b.BoundSubject),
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
			if in.BoundClaims, err = validateBoundClaims(*b.BoundClaims); err != nil {
				return nil, err
			}
			if in.ClaimMetadataMapping, err = optionalBoundClaims(b.ClaimMetadataMapping); err != nil {
				return nil, err
			}
			config, err := h.svc.AttachOIDC(ctx, actor, &in)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeAddIdentityOidcAuth, Metadata: oidcConfigMetadata(config),
			}})
			h.recordMethodTelemetry(ctx, telemetryAttached, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodOIDC)
			return &oidcAuthEnvelope{IdentityOIDCAuth: toOIDCAuthRes(config)}, nil
		},
	})

	route.Register(r, route.Route[oidcUpdateReq, oidcAuthEnvelope]{
		Method:      http.MethodPatch,
		Path:        "/oidc-auth/identities/{identityId}",
		OperationID: "updateOidcAuth",
		Description: "Update OIDC Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *oidcUpdateReq) error {
			if err := validateTrustedIPs(req.Body.AccessTokenTrustedIPs); err != nil {
				return err
			}
			return onAccessTokenTTL(validateOptionalTTLWithinMax(req.Body.AccessTokenTTL, req.Body.AccessTokenMaxTTL))
		},
		Handler: func(ctx context.Context, req *oidcUpdateReq) (*oidcAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			in := service.OIDCUpdateInput{
				IdentityID: strings.TrimSpace(req.IdentityID), BoundSubject: b.BoundSubject,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: b.AccessTokenNumUsesLimit, TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			}
			switch raw := strings.TrimSpace(string(b.TemplateID)); raw {
			case "":
			case "null":
				in.UnlinkTemplate = true
			default:
				var templateID uuid.UUID
				if err := json.Unmarshal(b.TemplateID, &templateID); err != nil {
					return nil, errutil.Invalid("Invalid uuid", "templateId")
				}
				in.TemplateID = &templateID
			}
			provider := oidcProviderFields{DiscoveryURL: b.OIDCDiscoveryURL, CACert: b.CACert, BoundIssuer: b.BoundIssuer, BoundAudiences: b.BoundAudiences}
			if err := provider.validate(in.TemplateID != nil); err != nil {
				return nil, err
			}
			in.DiscoveryURL, in.CACert, in.BoundIssuer, in.BoundAudiences = provider.DiscoveryURL, provider.CACert, provider.BoundIssuer, provider.BoundAudiences
			if in.BoundClaims, err = optionalBoundClaims(b.BoundClaims); err != nil {
				return nil, err
			}
			if in.ClaimMetadataMapping, err = optionalBoundClaims(b.ClaimMetadataMapping); err != nil {
				return nil, err
			}
			config, err := h.svc.UpdateOIDC(ctx, actor, &in)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateIdentityOidcAuth, Metadata: oidcConfigMetadata(config),
			}})
			h.recordMethodTelemetry(ctx, telemetryUpdated, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodOIDC)
			return &oidcAuthEnvelope{IdentityOIDCAuth: toOIDCAuthRes(config)}, nil
		},
	})

	route.Register(r, route.Route[oidcGetReq, oidcAuthEnvelope]{
		Method:      http.MethodGet,
		Path:        "/oidc-auth/identities/{identityId}",
		OperationID: "getOidcAuth",
		Description: "Retrieve OIDC Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *oidcGetReq) (*oidcAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.GetOIDC(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeGetIdentityOidcAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			return &oidcAuthEnvelope{IdentityOIDCAuth: toOIDCAuthRes(config)}, nil
		},
	})

	route.Register(r, route.Route[oidcRevokeReq, oidcAuthStoredEnvelope]{
		Method:      http.MethodDelete,
		Path:        "/oidc-auth/identities/{identityId}",
		OperationID: "deleteOidcAuth",
		Description: "Delete OIDC Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *oidcRevokeReq) (*oidcAuthStoredEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.RevokeOIDC(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeRevokeIdentityOidcAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			h.recordMethodTelemetry(ctx, telemetryRevoked, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodOIDC)
			return &oidcAuthStoredEnvelope{IdentityOIDCAuth: toOIDCAuthStoredRes(config.Auth)}, nil
		},
	})
}
