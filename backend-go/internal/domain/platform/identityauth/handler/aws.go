package handler

import (
	"context"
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

var (
	awsAccountIDPattern = regexp.MustCompile(`^\d{12}$`)
	awsARNPattern       = regexp.MustCompile(`^arn:aws(?:-us-gov)?:(iam|sts)::\d{12}:(user/[a-zA-Z0-9_.@+*/-]+|role/[a-zA-Z0-9_.@+*/-]+|assumed-role/[a-zA-Z0-9_.@+*/-]+|\*)$`)
)

const (
	awsAccountIDsMessage = "Each account ID must be a 12-digit number."
	awsARNsMessage       = "Each ARN must be in the format of 'arn:aws:iam::123456789012:user/UserName', 'arn:aws:iam::123456789012:role/RoleName', or 'arn:aws:iam::123456789012:*', 'arn:aws:sts::123456789012:assumed-role/RoleName'. GovCloud ARNs (arn:aws-us-gov:...) are also supported."
	// The TS schema refuses a pattern its regex safety check rejects, which for these patterns
	// means more than 25 wildcards.
	awsARNMaxWildcards = 25
)

// normalizeCommaList trims each entry and joins them with ", ".
func normalizeCommaList(list string) []string {
	parts := strings.Split(list, ",")
	for i := range parts {
		parts[i] = strings.TrimSpace(parts[i])
	}
	return parts
}

func parseAWSAccountIDs(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if len(raw) > 4096 {
		return "", errutil.Invalid("String must contain at most 4096 character(s)", "allowedAccountIds")
	}
	if raw == "" {
		return "", nil
	}
	ids := normalizeCommaList(raw)
	for _, id := range ids {
		if !awsAccountIDPattern.MatchString(id) {
			return "", errutil.Invalid(awsAccountIDsMessage, "allowedAccountIds")
		}
	}
	return strings.Join(ids, ", "), nil
}

func parseAWSPrincipalARNs(raw string) (string, error) {
	raw = strings.TrimSpace(raw)
	if len(raw) > 4096 {
		return "", errutil.Invalid("String must contain at most 4096 character(s)", "allowedPrincipalArns")
	}
	if raw == "" {
		return "", nil
	}
	arns := normalizeCommaList(raw)
	for _, arn := range arns {
		if strings.Count(arn, "*") > awsARNMaxWildcards || !awsARNPattern.MatchString(arn) {
			return "", errutil.Invalid(awsARNsMessage, "allowedPrincipalArns")
		}
	}
	return strings.Join(arns, ", "), nil
}

// awsAuthRes is the wire shape (IdentityAwsAuthsSchema).
type awsAuthRes struct {
	ID                      uuid.UUID          `json:"id"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	CreatedAt               time.Time          `json:"createdAt"`
	UpdatedAt               time.Time          `json:"updatedAt"`
	IdentityID              uuid.UUID          `json:"identityId"`
	Type                    string             `json:"type"`
	STSEndpoint             string             `json:"stsEndpoint"`
	AllowedPrincipalARNs    string             `json:"allowedPrincipalArns"`
	AllowedAccountIDs       string             `json:"allowedAccountIds"`
	AccessTokenPeriod       int64              `json:"accessTokenPeriod"`
}

func toAWSAuthRes(a *models.AWSAuth) awsAuthRes {
	rec := a.Record()
	return awsAuthRes{
		ID: rec.ID, AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs),
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, IdentityID: rec.IdentityID, Type: rec.Type,
		STSEndpoint: rec.STSEndpoint, AllowedPrincipalARNs: rec.AllowedPrincipalARNs, AllowedAccountIDs: rec.AllowedAccountIDs,
		AccessTokenPeriod: rec.Policy.Period,
	}
}

type awsConfigAudit struct {
	IdentityID              string             `json:"identityId"`
	STSEndpoint             string             `json:"stsEndpoint"`
	AllowedPrincipalARNs    string             `json:"allowedPrincipalArns"`
	AllowedAccountIDs       string             `json:"allowedAccountIds"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
}

func awsConfigMetadata(a *models.AWSAuth) awsConfigAudit {
	rec := a.Record()
	return awsConfigAudit{
		IdentityID: rec.IdentityID.String(), STSEndpoint: rec.STSEndpoint,
		AllowedPrincipalARNs: rec.AllowedPrincipalARNs, AllowedAccountIDs: rec.AllowedAccountIDs,
		AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs), AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit,
	}
}

type identityIDAudit struct {
	IdentityID string `json:"identityId"`
}

type (
	awsLoginReq struct {
		Body struct {
			IdentityID           string  `json:"identityId" validate:"required" doc:"The ID of the machine identity to login."`
			IAMHTTPRequestMethod *string `json:"iamHttpRequestMethod" validate:"omitempty,max=8" doc:"The HTTP request method used in the signed request."`
			IAMRequestBody       string  `json:"iamRequestBody" validate:"required,max=1024" doc:"The base64-encoded body of the signed request i.e. the encoding of Action=GetCallerIdentity&Version=2011-06-15."`
			IAMRequestHeaders    string  `json:"iamRequestHeaders" validate:"required,max=16384" doc:"The base64-encoded headers of the sigv4 signed request."`
			OrganizationSlug     *string `json:"organizationSlug" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
		}
	}

	awsIdentityReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity."`
	}

	awsAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to attach the configuration onto."`
		Body       struct {
			STSEndpoint             *string           `json:"stsEndpoint" doc:"The endpoint URL for the AWS STS API."`
			AllowedPrincipalARNs    *string           `json:"allowedPrincipalArns" doc:"The comma-separated list of trusted IAM principal ARNs that are allowed to authenticate with Infisical."`
			AllowedAccountIDs       *string           `json:"allowedAccountIds" doc:"The comma-separated list of trusted AWS account IDs that are allowed to authenticate with Infisical."`
			AccessTokenTrustedIPs   *[]trustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64            `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds."`
			AccessTokenMaxTTL       *int64            `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds."`
			AccessTokenNumUsesLimit *int64            `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		}
	}

	awsAuthEnvelope struct {
		IdentityAWSAuth awsAuthRes `json:"identityAwsAuth"`
	}
)

func (h *Handler) registerAWS(r *route.Router) {
	route.Register(r, route.Route[awsLoginReq, tokenRes]{
		Method:      http.MethodPost,
		Path:        "/aws-auth/login",
		OperationID: "loginWithAwsAuth",
		Description: "Login with AWS Auth for machine identity",
		Tags:        []string{"AWS Auth"},
		RateLimit:   IdentityLoginLimit,
		Validate: func(_ context.Context, req *awsLoginReq) error {
			method := "POST"
			if req.Body.IAMHTTPRequestMethod != nil {
				method = strings.TrimSpace(*req.Body.IAMHTTPRequestMethod)
			}
			if !strings.EqualFold(method, http.MethodPost) {
				return errutil.Invalid("Only POST is supported", "iamHttpRequestMethod")
			}
			req.Body.IAMHTTPRequestMethod = &method
			req.Body.IdentityID = strings.TrimSpace(req.Body.IdentityID)
			return nil
		},
		Handler: func(ctx context.Context, req *awsLoginReq) (*tokenRes, error) {
			if err := validateOrganizationSlug(req.Body.OrganizationSlug); err != nil {
				return nil, err
			}
			if err := h.checkLoginLimit(ctx, req.Body.IdentityID); err != nil {
				return nil, err
			}
			login, err := h.svc.LoginAWS(ctx, &service.AWSLoginInput{
				IdentityID: req.Body.IdentityID,
				Request: service.SignedSTSRequest{
					HTTPRequestMethod: *req.Body.IAMHTTPRequestMethod, Body: req.Body.IAMRequestBody, Headers: req.Body.IAMRequestHeaders,
				},
				OrganizationSlug: req.Body.OrganizationSlug, Client: loginClient(ctx),
			})
			if err != nil {
				h.auditRefusedLogin(ctx, err, auditlog.EventTypeLoginIdentityAwsAuthFailed)
				return nil, err
			}
			h.auditLogin(ctx, login.Identity, auditlog.EventTypeLoginIdentityAwsAuth, struct {
				IdentityID            string `json:"identityId"`
				IdentityAccessTokenID string `json:"identityAccessTokenId"`
				IdentityAWSAuthID     string `json:"identityAwsAuthId"`
			}{login.Auth.IdentityID().String(), login.TokenID.String(), login.Auth.ID().String()})
			h.telemetry.RecordLogin(ctx, login.Identity.ID().String(), login.Identity.OrgID().String(), auth.IdentityAuthMethodAWS)
			return &tokenRes{
				AccessToken: login.AccessToken, TokenType: "Bearer", ExpiresIn: login.TokenTTL,
				AccessTokenMaxTTL: login.Auth.Record().Policy.MaxTTL,
			}, nil
		},
	})

	route.Register(r, route.Route[awsAttachReq, awsAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/aws-auth/identities/{identityId}",
		OperationID: "attachAwsAuth",
		Description: "Attach AWS Auth configuration onto machine identity",
		Tags:        []string{"AWS Auth"},
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *awsAttachReq) error {
			b := &req.Body
			if b.STSEndpoint != nil && strings.TrimSpace(*b.STSEndpoint) == "" {
				return errutil.Invalid("String must contain at least 1 character(s)", "stsEndpoint")
			}
			if err := validateTrustedIPs(b.AccessTokenTrustedIPs); err != nil {
				return err
			}
			b.AccessTokenTTL, b.AccessTokenMaxTTL = orDefault(b.AccessTokenTTL, 2592000), orDefault(b.AccessTokenMaxTTL, 2592000)
			return validateTTLWithinMax(*b.AccessTokenTTL, *b.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *awsAttachReq) (*awsAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			settings := models.AWSSettings{STSEndpoint: "https://sts.amazonaws.com/"}
			if b.STSEndpoint != nil {
				settings.STSEndpoint = strings.TrimSpace(*b.STSEndpoint)
			}
			if b.AllowedPrincipalARNs != nil {
				if settings.AllowedPrincipalARNs, err = parseAWSPrincipalARNs(*b.AllowedPrincipalARNs); err != nil {
					return nil, err
				}
			}
			if b.AllowedAccountIDs != nil {
				if settings.AllowedAccountIDs, err = parseAWSAccountIDs(*b.AllowedAccountIDs); err != nil {
					return nil, err
				}
			}
			ips := trustedIPs(b.AccessTokenTrustedIPs)
			if ips == nil {
				ips = defaultTrustedIPs
			}
			config, err := h.svc.AttachAWS(ctx, actor, &service.AWSAttachInput{
				IdentityID: strings.TrimSpace(req.IdentityID), Settings: settings,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: orDefault(b.AccessTokenNumUsesLimit, 0), TrustedIPs: ips,
				},
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeAddIdentityAwsAuth, Metadata: awsConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryAttached, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodAWS)
			return &awsAuthEnvelope{IdentityAWSAuth: toAWSAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[awsAttachReq, awsAuthEnvelope]{
		Method:      http.MethodPatch,
		Path:        "/aws-auth/identities/{identityId}",
		OperationID: "updateAwsAuth",
		Description: "Update AWS Auth configuration on machine identity",
		Tags:        []string{"AWS Auth"},
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: func(_ context.Context, req *awsAttachReq) error {
			b := &req.Body
			if b.STSEndpoint != nil && strings.TrimSpace(*b.STSEndpoint) == "" {
				return errutil.Invalid("String must contain at least 1 character(s)", "stsEndpoint")
			}
			if err := validateTrustedIPs(b.AccessTokenTrustedIPs); err != nil {
				return err
			}
			return validateOptionalTTLWithinMax(b.AccessTokenTTL, b.AccessTokenMaxTTL)
		},
		Handler: func(ctx context.Context, req *awsAttachReq) (*awsAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			changes := models.AWSChanges{STSEndpoint: trimmed(b.STSEndpoint)}
			if b.AllowedPrincipalARNs != nil {
				arns, err := parseAWSPrincipalARNs(*b.AllowedPrincipalARNs)
				if err != nil {
					return nil, err
				}
				changes.AllowedPrincipalARNs = &arns
			}
			if b.AllowedAccountIDs != nil {
				ids, err := parseAWSAccountIDs(*b.AllowedAccountIDs)
				if err != nil {
					return nil, err
				}
				changes.AllowedAccountIDs = &ids
			}
			config, err := h.svc.UpdateAWS(ctx, actor, &service.AWSUpdateInput{
				IdentityID: req.IdentityID, Changes: changes,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: b.AccessTokenNumUsesLimit, TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateIdentityAwsAuth, Metadata: awsConfigMetadata(config.Auth),
			}})
			h.recordMethodTelemetry(ctx, telemetryUpdated, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodAWS)
			return &awsAuthEnvelope{IdentityAWSAuth: toAWSAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[awsIdentityReq, awsAuthEnvelope]{
		Method:      http.MethodGet,
		Path:        "/aws-auth/identities/{identityId}",
		OperationID: "getAwsAuth",
		Description: "Retrieve AWS Auth configuration on machine identity",
		Tags:        []string{"AWS Auth"},
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *awsIdentityReq) (*awsAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.GetAWS(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeGetIdentityAwsAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			return &awsAuthEnvelope{IdentityAWSAuth: toAWSAuthRes(config.Auth)}, nil
		},
	})

	route.Register(r, route.Route[awsIdentityReq, awsAuthEnvelope]{
		Method:      http.MethodDelete,
		Path:        "/aws-auth/identities/{identityId}",
		OperationID: "deleteAwsAuth",
		Description: "Delete AWS Auth configuration on machine identity",
		Tags:        []string{"AWS Auth"},
		RateLimit:   route.WriteLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *awsIdentityReq) (*awsAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.RevokeAWS(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeRevokeIdentityAwsAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			h.recordMethodTelemetry(ctx, telemetryRevoked, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodAWS)
			return &awsAuthEnvelope{IdentityAWSAuth: toAWSAuthRes(config.Auth)}, nil
		},
	})
}
