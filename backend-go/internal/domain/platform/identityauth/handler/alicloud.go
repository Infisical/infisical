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
	aliCloudVersion        = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}$`)
	aliCloudAccessKeyID    = regexp.MustCompile(`^[A-Za-z0-9]+$`)
	aliCloudTimestamp      = regexp.MustCompile(`^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$`)
	aliCloudSignatureNonce = regexp.MustCompile(`^[a-zA-Z0-9-_.]+$`)
	aliCloudSignature      = regexp.MustCompile(`^[A-Za-z0-9+/=]+$`)
	aliCloudRAMPrincipal   = regexp.MustCompile(`^acs:ram::[0-9]{16}:(user|role)/.*$`)
)

// normalizeAliCloudARNs rewrites a comma separated list of RAM user or role ARNs as "a, b".
func normalizeAliCloudARNs(list *string) error {
	if list == nil {
		return issue("invalid_type", "Required", "allowedArns")
	}
	trimmed := strings.TrimSpace(*list)
	if trimmed == "" {
		return errutil.Invalid("Allowed ARNs required", "allowedArns")
	}
	if utf8.RuneCountInString(trimmed) > 500 {
		return errutil.Invalid("Input exceeds the maximum limit of 500 characters", "allowedArns")
	}
	var arns []string
	for _, arn := range strings.Split(trimmed, ",") {
		arn = strings.TrimSpace(arn)
		if arn == "" {
			continue
		}
		if !aliCloudRAMPrincipal.MatchString(arn) {
			return errutil.Invalid("One or more ARNs are invalid", "allowedArns")
		}
		arns = append(arns, arn)
	}
	*list = strings.Join(arns, ", ")
	return nil
}

// aliCloudAuthRes is the wire shape (IdentityAlicloudAuthsSchema).
type aliCloudAuthRes struct {
	ID                      uuid.UUID          `json:"id"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	CreatedAt               time.Time          `json:"createdAt"`
	UpdatedAt               time.Time          `json:"updatedAt"`
	IdentityID              uuid.UUID          `json:"identityId"`
	Type                    string             `json:"type"`
	AllowedARNs             string             `json:"allowedArns"`
}

func toAliCloudAuthRes(a *models.AliCloudAuth) aliCloudAuthRes {
	rec := a.Record()
	return aliCloudAuthRes{
		ID: rec.ID, AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs),
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, IdentityID: rec.IdentityID, Type: rec.Type, AllowedARNs: rec.AllowedARNs,
	}
}

type aliCloudConfigAudit struct {
	IdentityID              string             `json:"identityId"`
	AllowedARNs             string             `json:"allowedArns"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
}

func aliCloudConfigMetadata(a *models.AliCloudAuth) aliCloudConfigAudit {
	rec := a.Record()
	return aliCloudConfigAudit{
		IdentityID: rec.IdentityID.String(), AllowedARNs: rec.AllowedARNs,
		AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs), AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit,
	}
}

type (
	aliCloudLoginReq struct {
		Body struct {
			IdentityID       string  `json:"identityId" validate:"required" doc:"The ID of the machine identity to login."`
			Action           string  `json:"Action" validate:"required,oneof=GetCallerIdentity" enum:"GetCallerIdentity" doc:"The Alibaba Cloud API action. For STS GetCallerIdentity, this should be 'GetCallerIdentity'."`
			Format           string  `json:"Format" validate:"required,oneof=JSON" enum:"JSON" doc:"The response format. For STS GetCallerIdentity, this should be 'JSON'."`
			Version          *string `json:"Version" validate:"required" doc:"The API version. This should be in 'YYYY-MM-DD' format (e.g., '2015-04-01')."`
			AccessKeyID      *string `json:"AccessKeyId" validate:"required" doc:"The AccessKey ID of the RAM user or STS token."`
			SignatureMethod  string  `json:"SignatureMethod" validate:"required,oneof=HMAC-SHA1" enum:"HMAC-SHA1" doc:"The signature algorithm. For STS GetCallerIdentity, this should be 'HMAC-SHA1'."`
			Timestamp        *string `json:"Timestamp" validate:"required" doc:"The timestamp of the request in UTC, formatted as 'YYYY-MM-DDTHH:mm:ssZ'."`
			SignatureVersion string  `json:"SignatureVersion" validate:"required,oneof=1.0" enum:"1.0" doc:"The signature version. For STS GetCallerIdentity, this should be '1.0'."`
			SignatureNonce   *string `json:"SignatureNonce" validate:"required" doc:"A unique random string to prevent replay attacks."`
			Signature        *string `json:"Signature" validate:"required" doc:"The signature string calculated based on the request parameters and AccessKey Secret."`
			OrganizationSlug *string `json:"organizationSlug" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
		}
	}

	aliCloudGetReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to retrieve the auth method for."`
	}

	aliCloudRevokeReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to revoke the auth method for."`
	}

	aliCloudAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to attach the configuration onto."`
		Body       struct {
			AllowedARNs             *string           `json:"allowedArns" doc:"The comma-separated list of trusted ARNs that are allowed to authenticate with Infisical."`
			AccessTokenTrustedIPs   *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		}
	}

	aliCloudUpdateReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update the auth method for."`
		Body       struct {
			AllowedARNs             *string           `json:"allowedArns" doc:"The comma-separated list of trusted ARNs that are allowed to authenticate with Infisical."`
			AccessTokenTrustedIPs   *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The new IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The new lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The new maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The new maximum number of times that an access token can be used."`
		}
	}

	aliCloudAuthEnvelope struct {
		IdentityAliCloudAuth aliCloudAuthRes `json:"identityAliCloudAuth"`
	}
)

func (h *Handler) registerAliCloud(r *route.Router) {
	tags := []string{"Alibaba Cloud Auth"}
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[aliCloudLoginReq, tokenRes]{
		Method:      http.MethodPost,
		Path:        "/alicloud-auth/login",
		OperationID: "loginWithAlicloudAuth",
		Description: "Login with Alibaba Cloud Auth for machine identity",
		Tags:        tags,
		RateLimit:   IdentityLoginLimit,
		Validate: func(_ context.Context, req *aliCloudLoginReq) error {
			b := &req.Body
			for _, field := range []struct {
				value   string
				shape   *regexp.Regexp
				message string
				name    string
			}{
				{*b.Version, aliCloudVersion, "Version must be in YYYY-MM-DD format", "Version"},
				{*b.AccessKeyID, aliCloudAccessKeyID, "AccessKeyId must be alphanumeric", "AccessKeyId"},
				{*b.Timestamp, aliCloudTimestamp, "Timestamp must be in YYYY-MM-DDTHH:mm:ssZ format", "Timestamp"},
				{*b.SignatureNonce, aliCloudSignatureNonce, "SignatureNonce must be at least 1 character long and contain only URL-safe characters (alphanumeric, -, _, .)", "SignatureNonce"},
				{*b.Signature, aliCloudSignature, "Signature must be base64 characters", "Signature"},
			} {
				if !field.shape.MatchString(field.value) {
					return errutil.Invalid(field.message, field.name)
				}
			}
			return nil
		},
		Handler: func(ctx context.Context, req *aliCloudLoginReq) (*tokenRes, error) {
			if err := validateOrganizationSlug(req.Body.OrganizationSlug); err != nil {
				return nil, err
			}
			identityID := strings.TrimSpace(req.Body.IdentityID)
			if err := h.checkLoginLimit(ctx, identityID); err != nil {
				return nil, err
			}
			login, err := h.svc.LoginAliCloud(ctx, &service.AliCloudLoginInput{
				IdentityID: identityID, OrganizationSlug: req.Body.OrganizationSlug, Client: loginClient(ctx),
				Request: service.AliCloudSignedRequest{
					Action: req.Body.Action, Format: req.Body.Format, Version: *req.Body.Version, AccessKeyID: *req.Body.AccessKeyID,
					SignatureMethod: req.Body.SignatureMethod, Timestamp: *req.Body.Timestamp, SignatureVersion: req.Body.SignatureVersion,
					SignatureNonce: *req.Body.SignatureNonce, Signature: *req.Body.Signature,
				},
			})
			if err != nil {
				h.auditRefusedLogin(ctx, err, auditlog.EventTypeLoginIdentityAlicloudAuthFailed)
				return nil, err
			}
			h.auditLogin(ctx, login.Identity, auditlog.EventTypeLoginIdentityAlicloudAuth, struct {
				IdentityID             string `json:"identityId"`
				IdentityAccessTokenID  string `json:"identityAccessTokenId"`
				IdentityAliCloudAuthID string `json:"identityAliCloudAuthId"`
			}{login.Auth.IdentityID().String(), login.TokenID.String(), login.Auth.ID().String()})
			h.telemetry.RecordLogin(ctx, login.Identity.ID().String(), login.Identity.OrgID().String(), auth.IdentityAuthMethodAliCloud)
			return &tokenRes{
				AccessToken: login.AccessToken, TokenType: "Bearer", ExpiresIn: login.TokenTTL,
				AccessTokenMaxTTL: login.Auth.Record().Policy.MaxTTL,
			}, nil
		},
	})

	route.Register(r, route.Route[aliCloudAttachReq, aliCloudAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/alicloud-auth/identities/{identityId}",
		OperationID: "attachAlicloudAuth",
		Description: "Attach Alibaba Cloud Auth configuration onto machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *aliCloudAttachReq) error {
			b := &req.Body
			if err := allIssues(normalizeAliCloudARNs(b.AllowedARNs), validateTrustedIPs(b.AccessTokenTrustedIPs)); err != nil {
				return err
			}
			b.AccessTokenTTL, b.AccessTokenMaxTTL = orDefault(b.AccessTokenTTL, 2592000), orDefault(b.AccessTokenMaxTTL, 2592000)
			return validateTTLWithinMax(*b.AccessTokenTTL, *b.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *aliCloudAttachReq) (*aliCloudAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			ips := trustedIPs(b.AccessTokenTrustedIPs)
			if ips == nil {
				ips = defaultTrustedIPs
			}
			config, err := h.svc.AttachAliCloud(ctx, actor, &service.AliCloudAttachInput{
				IdentityID:  strings.TrimSpace(req.IdentityID),
				AllowedARNs: *b.AllowedARNs,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: orDefault(b.AccessTokenNumUsesLimit, 0), TrustedIPs: ips,
				},
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeAddIdentityAlicloudAuth, Metadata: aliCloudConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryAttached, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodAliCloud)
			return &aliCloudAuthEnvelope{IdentityAliCloudAuth: toAliCloudAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[aliCloudUpdateReq, aliCloudAuthEnvelope]{
		Method:      http.MethodPatch,
		Path:        "/alicloud-auth/identities/{identityId}",
		OperationID: "updateAlicloudAuth",
		Description: "Update Alibaba Cloud Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *aliCloudUpdateReq) error {
			if err := allIssues(normalizeAliCloudARNs(req.Body.AllowedARNs), validateTrustedIPs(req.Body.AccessTokenTrustedIPs)); err != nil {
				return err
			}
			return validateOptionalTTLWithinMax(req.Body.AccessTokenTTL, req.Body.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *aliCloudUpdateReq) (*aliCloudAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			config, err := h.svc.UpdateAliCloud(ctx, actor, &service.AliCloudUpdateInput{
				IdentityID: req.IdentityID, AllowedARNs: *b.AllowedARNs,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: b.AccessTokenNumUsesLimit, TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateIdentityAlicloudAuth, Metadata: aliCloudConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryUpdated, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodAliCloud)
			return &aliCloudAuthEnvelope{IdentityAliCloudAuth: toAliCloudAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[aliCloudGetReq, aliCloudAuthEnvelope]{
		Method:      http.MethodGet,
		Path:        "/alicloud-auth/identities/{identityId}",
		OperationID: "getAlicloudAuth",
		Description: "Retrieve Alibaba Cloud Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *aliCloudGetReq) (*aliCloudAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.GetAliCloud(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeGetIdentityAlicloudAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			return &aliCloudAuthEnvelope{IdentityAliCloudAuth: toAliCloudAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[aliCloudRevokeReq, aliCloudAuthEnvelope]{
		Method:      http.MethodDelete,
		Path:        "/alicloud-auth/identities/{identityId}",
		OperationID: "deleteAlicloudAuth",
		Description: "Delete Alibaba Cloud Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *aliCloudRevokeReq) (*aliCloudAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.RevokeAliCloud(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeRevokeIdentityAlicloudAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			h.recordMethodTelemetry(ctx, telemetryRevoked, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodAliCloud)
			return &aliCloudAuthEnvelope{IdentityAliCloudAuth: toAliCloudAuthRes(config.Auth)}, nil
		},
	})
}
