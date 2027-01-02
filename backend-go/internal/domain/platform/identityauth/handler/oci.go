package handler

import (
	"context"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/identityauth/models"
	"github.com/infisical/api/internal/domain/platform/identityauth/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/iputil"
)

var (
	ociTenancy  = regexp.MustCompile(`^ocid1\.tenancy\.oc1\..+$`)
	ociUsername = regexp.MustCompile(`^[a-zA-Z0-9._@-]+$`)
)

// normalizeOCISettings trims the tenancy OCID and rewrites the comma separated usernames as
// "a, b", or nil when the list is empty.
func normalizeOCISettings(tenancyOCID, allowedUsernames *string) (models.OCISettings, error) {
	if tenancyOCID == nil {
		return models.OCISettings{}, issue("invalid_type", "Required", "tenancyOcid")
	}
	tenancy := strings.TrimSpace(*tenancyOCID)
	if tenancy == "" {
		return models.OCISettings{}, errutil.Invalid("Tenancy OCID cannot be empty.", "tenancyOcid")
	}
	if !ociTenancy.MatchString(tenancy) {
		return models.OCISettings{}, errutil.Invalid("Invalid Tenancy OCID format. Must start with ocid1.tenancy.oc1.", "tenancyOcid")
	}
	settings := models.OCISettings{TenancyOCID: tenancy}
	if allowedUsernames == nil {
		return settings, nil
	}
	trimmed := strings.TrimSpace(*allowedUsernames)
	if utf8.RuneCountInString(trimmed) > 500 {
		return models.OCISettings{}, errutil.Invalid("Input exceeds the maximum limit of 500 characters", "allowedUsernames")
	}
	var usernames []string
	for _, username := range strings.Split(trimmed, ",") {
		username = strings.TrimSpace(username)
		if username == "" {
			continue
		}
		if !ociUsername.MatchString(username) {
			return models.OCISettings{}, errutil.Invalid("One or more usernames are invalid", "allowedUsernames")
		}
		usernames = append(usernames, username)
	}
	if len(usernames) > 0 {
		joined := strings.Join(usernames, ", ")
		settings.AllowedUsernames = &joined
	}
	return settings, nil
}

// ociAuthRes is the wire shape (IdentityOciAuthsSchema).
type ociAuthRes struct {
	ID                      uuid.UUID          `json:"id"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	CreatedAt               time.Time          `json:"createdAt"`
	UpdatedAt               time.Time          `json:"updatedAt"`
	IdentityID              uuid.UUID          `json:"identityId"`
	Type                    string             `json:"type"`
	TenancyOCID             string             `json:"tenancyOcid"`
	AllowedUsernames        *string            `json:"allowedUsernames"`
	AccessTokenPeriod       int64              `json:"accessTokenPeriod"`
}

func toOCIAuthRes(a *models.OCIAuth) ociAuthRes {
	rec := a.Record()
	return ociAuthRes{
		ID: rec.ID, AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs),
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, IdentityID: rec.IdentityID, Type: rec.Type,
		TenancyOCID: rec.TenancyOCID, AllowedUsernames: rec.AllowedUsernames, AccessTokenPeriod: rec.Policy.Period,
	}
}

type ociConfigAudit struct {
	IdentityID              string             `json:"identityId"`
	TenancyOCID             string             `json:"tenancyOcid"`
	AllowedUsernames        *string            `json:"allowedUsernames"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
}

func ociConfigMetadata(a *models.OCIAuth) ociConfigAudit {
	rec := a.Record()
	return ociConfigAudit{
		IdentityID: rec.IdentityID.String(), TenancyOCID: rec.TenancyOCID, AllowedUsernames: emptyAsNil(rec.AllowedUsernames),
		AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs), AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit,
	}
}

type (
	ociLoginReq struct {
		Body struct {
			IdentityID string `json:"identityId" validate:"required" doc:"The ID of the machine identity to login."`
			UserOCID   string `json:"userOcid" validate:"required" doc:"The OCID of the user attempting login."`
			Headers    *struct {
				Authorization *string `json:"authorization" validate:"required"`
				Host          *string `json:"host" validate:"required"`
				XDate         *string `json:"x-date"`
				Date          *string `json:"date"`
			} `json:"headers" validate:"required" doc:"The headers of the signed request."`
			OrganizationSlug *string `json:"organizationSlug" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
		}
	}

	ociGetReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to retrieve the auth method for."`
	}

	ociRevokeReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to revoke the auth method for."`
	}

	ociAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to attach the configuration onto."`
		Body       struct {
			TenancyOCID             *string           `json:"tenancyOcid" doc:"The OCID of your tenancy."`
			AllowedUsernames        *string           `json:"allowedUsernames" doc:"The comma-separated list of trusted OCI account usernames that are allowed to authenticate with Infisical."`
			AccessTokenTrustedIPs   *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		}
	}

	ociUpdateReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update the auth method for."`
		Body       struct {
			TenancyOCID             *string           `json:"tenancyOcid" doc:"The OCID of your tenancy."`
			AllowedUsernames        *string           `json:"allowedUsernames" doc:"The comma-separated list of trusted OCI account usernames that are allowed to authenticate with Infisical."`
			AccessTokenTrustedIPs   *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The new IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The new lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The new maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The new maximum number of times that an access token can be used."`
		}
	}

	ociAuthEnvelope struct {
		IdentityOCIAuth ociAuthRes `json:"identityOciAuth"`
	}
)

func (h *Handler) registerOCI(r *route.Router) {
	tags := []string{"OCI Auth"}
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[ociLoginReq, tokenRes]{
		Method:      http.MethodPost,
		Path:        "/oci-auth/login",
		OperationID: "loginWithOciAuth",
		Description: "Login with OCI Auth for machine identity",
		Tags:        tags,
		RateLimit:   IdentityLoginLimit,
		Validate: func(_ context.Context, req *ociLoginReq) error {
			if headers := req.Body.Headers; deref(headers.Date) == "" && deref(headers.XDate) == "" {
				return errutil.Invalid("Either date or x-date must be provided", "headers", "headers", "date")
			}
			return nil
		},
		Handler: func(ctx context.Context, req *ociLoginReq) (*tokenRes, error) {
			if err := validateOrganizationSlug(req.Body.OrganizationSlug); err != nil {
				return nil, err
			}
			identityID := strings.TrimSpace(req.Body.IdentityID)
			if err := h.checkLoginLimit(ctx, identityID); err != nil {
				return nil, err
			}
			login, err := h.svc.LoginOCI(ctx, &service.OCILoginInput{
				IdentityID: identityID, OrganizationSlug: req.Body.OrganizationSlug, Client: loginClient(ctx),
				UserOCID: strings.TrimSpace(req.Body.UserOCID),
				Headers: service.OCISignedHeaders{
					Authorization: *req.Body.Headers.Authorization, Host: *req.Body.Headers.Host,
					XDate: req.Body.Headers.XDate, Date: req.Body.Headers.Date,
				},
			})
			if err != nil {
				h.auditRefusedLogin(ctx, err, auditlog.EventTypeLoginIdentityOciAuthFailed)
				return nil, err
			}
			h.auditLogin(ctx, login.Identity, auditlog.EventTypeLoginIdentityOciAuth, struct {
				IdentityID            string `json:"identityId"`
				IdentityAccessTokenID string `json:"identityAccessTokenId"`
				IdentityOCIAuthID     string `json:"identityOciAuthId"`
			}{login.Auth.IdentityID().String(), login.TokenID.String(), login.Auth.ID().String()})
			h.telemetry.RecordLogin(ctx, login.Identity.ID().String(), login.Identity.OrgID().String(), auth.IdentityAuthMethodOCI)
			return &tokenRes{
				AccessToken: login.AccessToken, TokenType: "Bearer", ExpiresIn: login.TokenTTL,
				AccessTokenMaxTTL: login.Auth.Record().Policy.MaxTTL,
			}, nil
		},
	})

	route.Register(r, route.Route[ociAttachReq, ociAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/oci-auth/identities/{identityId}",
		OperationID: "attachOciAuth",
		Description: "Attach OCI Auth configuration onto machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *ociAttachReq) error {
			b := &req.Body
			_, settingsErr := normalizeOCISettings(b.TenancyOCID, b.AllowedUsernames)
			if err := allIssues(settingsErr, validateTrustedIPs(b.AccessTokenTrustedIPs)); err != nil {
				return err
			}
			b.AccessTokenTTL, b.AccessTokenMaxTTL = orDefault(b.AccessTokenTTL, 2592000), orDefault(b.AccessTokenMaxTTL, 2592000)
			return validateTTLWithinMax(*b.AccessTokenTTL, *b.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *ociAttachReq) (*ociAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			settings, err := normalizeOCISettings(b.TenancyOCID, b.AllowedUsernames)
			if err != nil {
				return nil, err
			}
			ips := trustedIPs(b.AccessTokenTrustedIPs)
			if ips == nil {
				ips = defaultTrustedIPs
			}
			config, err := h.svc.AttachOCI(ctx, actor, &service.OCIAttachInput{
				IdentityID: strings.TrimSpace(req.IdentityID),
				Settings:   settings,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: orDefault(b.AccessTokenNumUsesLimit, 0), TrustedIPs: ips,
				},
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeAddIdentityOciAuth, Metadata: ociConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryAttached, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodOCI)
			return &ociAuthEnvelope{IdentityOCIAuth: toOCIAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[ociUpdateReq, ociAuthEnvelope]{
		Method:      http.MethodPatch,
		Path:        "/oci-auth/identities/{identityId}",
		OperationID: "updateOciAuth",
		Description: "Update OCI Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *ociUpdateReq) error {
			_, settingsErr := normalizeOCISettings(req.Body.TenancyOCID, req.Body.AllowedUsernames)
			if err := allIssues(settingsErr, validateTrustedIPs(req.Body.AccessTokenTrustedIPs)); err != nil {
				return err
			}
			return validateOptionalTTLWithinMax(req.Body.AccessTokenTTL, req.Body.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *ociUpdateReq) (*ociAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			settings, err := normalizeOCISettings(b.TenancyOCID, b.AllowedUsernames)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.UpdateOCI(ctx, actor, &service.OCIUpdateInput{
				IdentityID: req.IdentityID, Settings: settings,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: b.AccessTokenNumUsesLimit, TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateIdentityOciAuth, Metadata: ociConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryUpdated, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodOCI)
			return &ociAuthEnvelope{IdentityOCIAuth: toOCIAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[ociGetReq, ociAuthEnvelope]{
		Method:      http.MethodGet,
		Path:        "/oci-auth/identities/{identityId}",
		OperationID: "getOciAuth",
		Description: "Retrieve OCI Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *ociGetReq) (*ociAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.GetOCI(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeGetIdentityOciAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			return &ociAuthEnvelope{IdentityOCIAuth: toOCIAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[ociRevokeReq, ociAuthEnvelope]{
		Method:      http.MethodDelete,
		Path:        "/oci-auth/identities/{identityId}",
		OperationID: "deleteOciAuth",
		Description: "Delete OCI Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *ociRevokeReq) (*ociAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.RevokeOCI(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeRevokeIdentityOciAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			h.recordMethodTelemetry(ctx, telemetryRevoked, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodOCI)
			return &ociAuthEnvelope{IdentityOCIAuth: toOCIAuthRes(config.Auth)}, nil
		},
	})
}

func deref(s *string) string {
	if s == nil {
		return ""
	}
	return *s
}

// emptyAsNil mirrors the audit metadata's `allowedUsernames || null`.
func emptyAsNil(s *string) *string {
	if s == nil || *s == "" {
		return nil
	}
	return s
}
