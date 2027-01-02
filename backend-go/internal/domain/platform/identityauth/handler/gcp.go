package handler

import (
	"context"
	"fmt"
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

// commaSeparatedList stores an allow list with its entries trimmed and joined by ", ".
func commaSeparatedList(list string) string {
	list = strings.TrimSpace(list)
	if list == "" {
		return ""
	}
	entries := strings.Split(list, ",")
	for i := range entries {
		entries[i] = strings.TrimSpace(entries[i])
	}
	return strings.Join(entries, ", ")
}

func optionalCommaSeparatedList(list *string) *string {
	if list == nil {
		return nil
	}
	normalized := commaSeparatedList(*list)
	return &normalized
}

// gcpAuthRes is the wire shape (IdentityGcpAuthsSchema).
type gcpAuthRes struct {
	ID                      uuid.UUID          `json:"id"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	CreatedAt               time.Time          `json:"createdAt"`
	UpdatedAt               time.Time          `json:"updatedAt"`
	IdentityID              uuid.UUID          `json:"identityId"`
	Type                    string             `json:"type"`
	AllowedServiceAccounts  *string            `json:"allowedServiceAccounts"`
	AllowedProjects         *string            `json:"allowedProjects"`
	AllowedZones            *string            `json:"allowedZones"`
	AccessTokenPeriod       int64              `json:"accessTokenPeriod"`
}

func toGCPAuthRes(a *models.GCPAuth) gcpAuthRes {
	rec := a.Record()
	return gcpAuthRes{
		ID: rec.ID, AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs),
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, IdentityID: rec.IdentityID, Type: string(rec.Type),
		AllowedServiceAccounts: rec.AllowedServiceAccounts, AllowedProjects: rec.AllowedProjects, AllowedZones: rec.AllowedZones,
		AccessTokenPeriod: rec.Policy.Period,
	}
}

type gcpConfigAudit struct {
	IdentityID              string             `json:"identityId"`
	Type                    string             `json:"type"`
	AllowedServiceAccounts  *string            `json:"allowedServiceAccounts"`
	AllowedProjects         *string            `json:"allowedProjects"`
	AllowedZones            *string            `json:"allowedZones"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
}

func gcpConfigMetadata(a *models.GCPAuth) gcpConfigAudit {
	rec := a.Record()
	return gcpConfigAudit{
		IdentityID: rec.IdentityID.String(), Type: string(rec.Type),
		AllowedServiceAccounts: rec.AllowedServiceAccounts, AllowedProjects: rec.AllowedProjects, AllowedZones: rec.AllowedZones,
		AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs), AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit,
	}
}

type (
	gcpLoginReq struct {
		Body struct {
			IdentityID       string  `json:"identityId" validate:"required" doc:"The ID of the machine identity to login."`
			JWT              string  `json:"jwt" validate:"required"`
			OrganizationSlug *string `json:"organizationSlug" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
		}
	}

	gcpGetReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to retrieve the auth method for."`
	}

	gcpRevokeReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to revoke the auth method for."`
	}

	gcpAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to attach the configuration onto."`
		Body       struct {
			Type                    string            `json:"type" validate:"required" enum:"iam,gce"`
			AllowedServiceAccounts  *string           `json:"allowedServiceAccounts" doc:"The comma-separated list of trusted service account emails corresponding to the GCE resource(s) allowed to authenticate with Infisical."`
			AllowedProjects         *string           `json:"allowedProjects" doc:"The comma-separated list of trusted GCP projects that the GCE instance must belong to authenticate with Infisical."`
			AllowedZones            *string           `json:"allowedZones" doc:"The comma-separated list of trusted zones that the GCE instances must belong to authenticate with Infisical."`
			AccessTokenTrustedIPs   *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		}
	}

	gcpUpdateReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update the auth method for."`
		Body       struct {
			Type                    *string           `json:"type" enum:"iam,gce"`
			AllowedServiceAccounts  *string           `json:"allowedServiceAccounts" doc:"The new comma-separated list of trusted service account emails corresponding to the GCE resource(s) allowed to authenticate with Infisical."`
			AllowedProjects         *string           `json:"allowedProjects" doc:"The new comma-separated list of trusted GCP projects that the GCE instance must belong to authenticate with Infisical."`
			AllowedZones            *string           `json:"allowedZones" doc:"The new comma-separated list of trusted zones that the GCE instances must belong to authenticate with Infisical."`
			AccessTokenTrustedIPs   *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The new IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The new lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The new maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The new maximum number of times that an access token can be used."`
		}
	}

	gcpAuthEnvelope struct {
		IdentityGCPAuth gcpAuthRes `json:"identityGcpAuth"`
	}
)

// validateGCPType words an unknown type as the TS enum does; an update may leave the type out.
func validateGCPType(authType *string) error {
	if authType == nil || *authType == "iam" || *authType == "gce" {
		return nil
	}
	return issue("invalid_enum_value", fmt.Sprintf("Invalid enum value. Expected 'iam' | 'gce', received '%s'", *authType), "type")
}

func (h *Handler) registerGCP(r *route.Router) {
	tags := []string{"GCP Auth"}
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[gcpLoginReq, tokenRes]{
		Method:      http.MethodPost,
		Path:        "/gcp-auth/login",
		OperationID: "loginWithGcpAuth",
		Description: "Login with GCP Auth for machine identity",
		Tags:        tags,
		RateLimit:   IdentityLoginLimit,
		Handler: func(ctx context.Context, req *gcpLoginReq) (*tokenRes, error) {
			if err := validateOrganizationSlug(req.Body.OrganizationSlug); err != nil {
				return nil, err
			}
			identityID := strings.TrimSpace(req.Body.IdentityID)
			if err := h.checkLoginLimit(ctx, identityID); err != nil {
				return nil, err
			}
			login, err := h.svc.LoginGCP(ctx, service.GCPLoginInput{
				IdentityID: identityID, JWT: req.Body.JWT, OrganizationSlug: req.Body.OrganizationSlug, Client: loginClient(ctx),
			})
			if err != nil {
				h.auditRefusedLogin(ctx, err, auditlog.EventTypeLoginIdentityGcpAuthFailed)
				return nil, err
			}
			h.auditLogin(ctx, login.Identity, auditlog.EventTypeLoginIdentityGcpAuth, struct {
				IdentityID            string `json:"identityId"`
				IdentityAccessTokenID string `json:"identityAccessTokenId"`
				IdentityGCPAuthID     string `json:"identityGcpAuthId"`
			}{login.Auth.IdentityID().String(), login.TokenID.String(), login.Auth.ID().String()})
			h.telemetry.RecordLogin(ctx, login.Identity.ID().String(), login.Identity.OrgID().String(), auth.IdentityAuthMethodGCP)
			return &tokenRes{
				AccessToken: login.AccessToken, TokenType: "Bearer", ExpiresIn: login.TokenTTL,
				AccessTokenMaxTTL: login.Auth.Record().Policy.MaxTTL,
			}, nil
		},
	})

	route.Register(r, route.Route[gcpAttachReq, gcpAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/gcp-auth/identities/{identityId}",
		OperationID: "attachGcpAuth",
		Description: "Attach GCP Auth configuration onto machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *gcpAttachReq) error {
			b := &req.Body
			if err := allIssues(validateGCPType(&b.Type), validateTrustedIPs(b.AccessTokenTrustedIPs)); err != nil {
				return err
			}
			b.AccessTokenTTL, b.AccessTokenMaxTTL = orDefault(b.AccessTokenTTL, 2592000), orDefault(b.AccessTokenMaxTTL, 2592000)
			return validateTTLWithinMax(*b.AccessTokenTTL, *b.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *gcpAttachReq) (*gcpAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			list := func(v *string) *string {
				if v == nil {
					v = new(string)
				}
				return optionalCommaSeparatedList(v)
			}
			ips := trustedIPs(b.AccessTokenTrustedIPs)
			if ips == nil {
				ips = defaultTrustedIPs
			}
			config, err := h.svc.AttachGCP(ctx, actor, &service.GCPAttachInput{
				IdentityID: strings.TrimSpace(req.IdentityID),
				Settings: models.GCPSettings{
					Type: models.GCPAuthType(b.Type), AllowedServiceAccounts: list(b.AllowedServiceAccounts),
					AllowedProjects: list(b.AllowedProjects), AllowedZones: list(b.AllowedZones),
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
				Type: auditlog.EventTypeAddIdentityGcpAuth, Metadata: gcpConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryAttached, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodGCP)
			return &gcpAuthEnvelope{IdentityGCPAuth: toGCPAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[gcpUpdateReq, gcpAuthEnvelope]{
		Method:      http.MethodPatch,
		Path:        "/gcp-auth/identities/{identityId}",
		OperationID: "updateGcpAuth",
		Description: "Update GCP Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *gcpUpdateReq) error {
			if err := allIssues(validateGCPType(req.Body.Type), validateTrustedIPs(req.Body.AccessTokenTrustedIPs)); err != nil {
				return err
			}
			return validateOptionalTTLWithinMax(req.Body.AccessTokenTTL, req.Body.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *gcpUpdateReq) (*gcpAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			changes := models.GCPChanges{
				AllowedServiceAccounts: optionalCommaSeparatedList(b.AllowedServiceAccounts),
				AllowedProjects:        optionalCommaSeparatedList(b.AllowedProjects),
				AllowedZones:           optionalCommaSeparatedList(b.AllowedZones),
			}
			if b.Type != nil {
				authType := models.GCPAuthType(*b.Type)
				changes.Type = &authType
			}
			config, err := h.svc.UpdateGCP(ctx, actor, &service.GCPUpdateInput{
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
				Type: auditlog.EventTypeUpdateIdentityGcpAuth, Metadata: gcpConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryUpdated, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodGCP)
			return &gcpAuthEnvelope{IdentityGCPAuth: toGCPAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[gcpGetReq, gcpAuthEnvelope]{
		Method:      http.MethodGet,
		Path:        "/gcp-auth/identities/{identityId}",
		OperationID: "getGcpAuth",
		Description: "Retrieve GCP Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *gcpGetReq) (*gcpAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.GetGCP(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeGetIdentityGcpAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			return &gcpAuthEnvelope{IdentityGCPAuth: toGCPAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[gcpRevokeReq, gcpAuthEnvelope]{
		Method:      http.MethodDelete,
		Path:        "/gcp-auth/identities/{identityId}",
		OperationID: "deleteGcpAuth",
		Description: "Delete GCP Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *gcpRevokeReq) (*gcpAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.RevokeGCP(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeRevokeIdentityGcpAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			h.recordMethodTelemetry(ctx, telemetryRevoked, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodGCP)
			return &gcpAuthEnvelope{IdentityGCPAuth: toGCPAuthRes(config.Auth)}, nil
		},
	})
}
