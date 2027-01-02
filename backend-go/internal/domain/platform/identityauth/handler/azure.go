package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/iputil"
)

// azureAuthRes is the wire shape (IdentityAzureAuthsSchema).
type azureAuthRes struct {
	ID                         uuid.UUID          `json:"id"`
	AccessTokenTTL             int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL          int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit    int64              `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs      []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	CreatedAt                  time.Time          `json:"createdAt"`
	UpdatedAt                  time.Time          `json:"updatedAt"`
	IdentityID                 uuid.UUID          `json:"identityId"`
	TenantID                   string             `json:"tenantId"`
	Resource                   string             `json:"resource"`
	AllowedServicePrincipalIDs string             `json:"allowedServicePrincipalIds"`
	AccessTokenPeriod          int64              `json:"accessTokenPeriod"`
}

func toAzureAuthRes(a *models.AzureAuth) azureAuthRes {
	rec := a.Record()
	return azureAuthRes{
		ID: rec.ID, AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs),
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, IdentityID: rec.IdentityID,
		TenantID: rec.TenantID, Resource: rec.Resource, AllowedServicePrincipalIDs: rec.AllowedServicePrincipalIDs,
		AccessTokenPeriod: rec.Policy.Period,
	}
}

type azureConfigAudit struct {
	IdentityID              string             `json:"identityId"`
	TenantID                string             `json:"tenantId"`
	Resource                string             `json:"resource"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
}

func azureConfigMetadata(a *models.AzureAuth) azureConfigAudit {
	rec := a.Record()
	return azureConfigAudit{
		IdentityID: rec.IdentityID.String(), TenantID: rec.TenantID, Resource: rec.Resource,
		AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs), AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit,
	}
}

type (
	azureLoginReq struct {
		Body struct {
			IdentityID       string  `json:"identityId" validate:"required" doc:"The ID of the machine identity to login."`
			JWT              string  `json:"jwt" validate:"required"`
			OrganizationSlug *string `json:"organizationSlug" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
		}
	}

	azureGetReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to retrieve the auth method for."`
	}

	azureRevokeReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to revoke the auth method for."`
	}

	azureAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to login."`
		Body       struct {
			TenantID                   *string           `json:"tenantId" validate:"required" doc:"The tenant ID for the Azure AD organization."`
			Resource                   *string           `json:"resource" validate:"required" doc:"The resource URL for the application registered in Azure AD."`
			AllowedServicePrincipalIDs *string           `json:"allowedServicePrincipalIds" doc:"The comma-separated list of Azure AD service principal IDs that are allowed to authenticate with Infisical."`
			AccessTokenTrustedIPs      *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL             *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL          *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit    *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		}
	}

	azureUpdateReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update the auth method for."`
		Body       struct {
			TenantID                   *string           `json:"tenantId" doc:"The new tenant ID for the Azure AD organization."`
			Resource                   *string           `json:"resource" doc:"The new resource URL for the application registered in Azure AD."`
			AllowedServicePrincipalIDs *string           `json:"allowedServicePrincipalIds" doc:"The new comma-separated list of Azure AD service principal IDs that are allowed to authenticate with Infisical."`
			AccessTokenTrustedIPs      *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The new IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL             *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The new lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL          *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The new maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit    *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The new maximum number of times that an access token can be used."`
		}
	}

	azureAuthEnvelope struct {
		IdentityAzureAuth azureAuthRes `json:"identityAzureAuth"`
	}
)

func (h *Handler) registerAzure(r *route.Router) {
	tags := []string{"Azure Auth"}
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[azureLoginReq, tokenRes]{
		Method:      http.MethodPost,
		Path:        "/azure-auth/login",
		OperationID: "loginWithAzureAuth",
		Description: "Login with Azure Auth for machine identity",
		Tags:        tags,
		RateLimit:   IdentityLoginLimit,
		Handler: func(ctx context.Context, req *azureLoginReq) (*tokenRes, error) {
			if err := validateOrganizationSlug(req.Body.OrganizationSlug); err != nil {
				return nil, err
			}
			identityID := strings.TrimSpace(req.Body.IdentityID)
			if err := h.checkLoginLimit(ctx, identityID); err != nil {
				return nil, err
			}
			login, err := h.svc.LoginAzure(ctx, service.AzureLoginInput{
				IdentityID: identityID, JWT: req.Body.JWT, OrganizationSlug: req.Body.OrganizationSlug, Client: loginClient(ctx),
			})
			if err != nil {
				h.auditRefusedLogin(ctx, err, auditlog.EventTypeLoginIdentityAzureAuthFailed)
				return nil, err
			}
			h.auditLogin(ctx, login.Identity, auditlog.EventTypeLoginIdentityAzureAuth, struct {
				IdentityID            string `json:"identityId"`
				IdentityAccessTokenID string `json:"identityAccessTokenId"`
				IdentityAzureAuthID   string `json:"identityAzureAuthId"`
			}{login.Auth.IdentityID().String(), login.TokenID.String(), login.Auth.ID().String()})
			h.telemetry.RecordLogin(ctx, login.Identity.ID().String(), login.Identity.OrgID().String(), auth.IdentityAuthMethodAzure)
			return &tokenRes{
				AccessToken: login.AccessToken, TokenType: "Bearer", ExpiresIn: login.TokenTTL,
				AccessTokenMaxTTL: login.Auth.Record().Policy.MaxTTL,
			}, nil
		},
	})

	route.Register(r, route.Route[azureAttachReq, azureAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/azure-auth/identities/{identityId}",
		OperationID: "attachAzureAuth",
		Description: "Attach Azure Auth configuration onto machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *azureAttachReq) error {
			b := &req.Body
			if err := validateTrustedIPs(b.AccessTokenTrustedIPs); err != nil {
				return err
			}
			b.AccessTokenTTL, b.AccessTokenMaxTTL = orDefault(b.AccessTokenTTL, 2592000), orDefault(b.AccessTokenMaxTTL, 2592000)
			return validateTTLWithinMax(*b.AccessTokenTTL, *b.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *azureAttachReq) (*azureAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			allowed := ""
			if b.AllowedServicePrincipalIDs != nil {
				allowed = commaSeparatedList(*b.AllowedServicePrincipalIDs)
			}
			ips := trustedIPs(b.AccessTokenTrustedIPs)
			if ips == nil {
				ips = defaultTrustedIPs
			}
			config, err := h.svc.AttachAzure(ctx, actor, &service.AzureAttachInput{
				IdentityID: strings.TrimSpace(req.IdentityID),
				Settings: models.AzureSettings{
					TenantID: strings.TrimSpace(*b.TenantID), Resource: strings.TrimSpace(*b.Resource), AllowedServicePrincipalIDs: allowed,
				},
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: orDefault(b.AccessTokenNumUsesLimit, 0), TrustedIPs: ips,
				},
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeAddIdentityAzureAuth, Metadata: azureConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryAttached, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodAzure)
			return &azureAuthEnvelope{IdentityAzureAuth: toAzureAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[azureUpdateReq, azureAuthEnvelope]{
		Method:      http.MethodPatch,
		Path:        "/azure-auth/identities/{identityId}",
		OperationID: "updateAzureAuth",
		Description: "Update Azure Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *azureUpdateReq) error {
			if err := validateTrustedIPs(req.Body.AccessTokenTrustedIPs); err != nil {
				return err
			}
			return validateOptionalTTLWithinMax(req.Body.AccessTokenTTL, req.Body.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *azureUpdateReq) (*azureAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			changes := models.AzureChanges{
				TenantID: trimmed(b.TenantID), Resource: trimmed(b.Resource),
				AllowedServicePrincipalIDs: optionalCommaSeparatedList(b.AllowedServicePrincipalIDs),
			}
			config, err := h.svc.UpdateAzure(ctx, actor, &service.AzureUpdateInput{
				IdentityID: strings.TrimSpace(req.IdentityID), Changes: changes,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: b.AccessTokenNumUsesLimit, TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateIdentityAzureAuth, Metadata: azureConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryUpdated, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodAzure)
			return &azureAuthEnvelope{IdentityAzureAuth: toAzureAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[azureGetReq, azureAuthEnvelope]{
		Method:      http.MethodGet,
		Path:        "/azure-auth/identities/{identityId}",
		OperationID: "getAzureAuth",
		Description: "Retrieve Azure Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *azureGetReq) (*azureAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.GetAzure(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeGetIdentityAzureAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			return &azureAuthEnvelope{IdentityAzureAuth: toAzureAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[azureRevokeReq, azureAuthEnvelope]{
		Method:      http.MethodDelete,
		Path:        "/azure-auth/identities/{identityId}",
		OperationID: "deleteAzureAuth",
		Description: "Delete Azure Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *azureRevokeReq) (*azureAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.RevokeAzure(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeRevokeIdentityAzureAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			h.recordMethodTelemetry(ctx, telemetryRevoked, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodAzure)
			return &azureAuthEnvelope{IdentityAzureAuth: toAzureAuthRes(config.Auth)}, nil
		},
	})
}
