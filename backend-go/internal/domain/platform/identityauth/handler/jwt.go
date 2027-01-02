package handler

import (
	"context"
	"fmt"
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

// Bound claims are stored as jsonb, which has no width, so the request is their only bound.
const (
	maxPolicyClaimEntries     = 50
	maxPolicyClaimValueLength = 8192
	maxPolicyFieldLength      = 255
)

// jwtAuthStoredRes is the wire shape without the config's secrets (the revoke response).
type jwtAuthStoredRes struct {
	ID                      uuid.UUID          `json:"id"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	IdentityID              uuid.UUID          `json:"identityId"`
	ConfigurationType       string             `json:"configurationType"`
	JWKSURL                 string             `json:"jwksUrl"`
	BoundIssuer             string             `json:"boundIssuer"`
	BoundAudiences          string             `json:"boundAudiences"`
	BoundClaims             map[string]string  `json:"boundClaims"`
	BoundSubject            string             `json:"boundSubject"`
	CreatedAt               time.Time          `json:"createdAt"`
	UpdatedAt               time.Time          `json:"updatedAt"`
	AccessTokenPeriod       int64              `json:"accessTokenPeriod"`
}

// jwtAuthRes adds the CA certificate and public keys in the clear.
type jwtAuthRes struct {
	jwtAuthStoredRes
	JWKSCACert string   `json:"jwksCaCert"`
	PublicKeys []string `json:"publicKeys"`
}

func toJWTAuthStoredRes(a *models.JWTAuth) jwtAuthStoredRes {
	rec := a.Record()
	return jwtAuthStoredRes{
		ID: rec.ID, AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs),
		IdentityID: rec.IdentityID, ConfigurationType: rec.ConfigurationType, JWKSURL: rec.JWKSURL,
		BoundIssuer: rec.BoundIssuer, BoundAudiences: rec.BoundAudiences, BoundClaims: rec.BoundClaims, BoundSubject: rec.BoundSubject,
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, AccessTokenPeriod: rec.Policy.Period,
	}
}

func toJWTAuthRes(config *service.JWTConfig) jwtAuthRes {
	publicKeys := config.PublicKeys
	if publicKeys == nil {
		publicKeys = []string{}
	}
	return jwtAuthRes{jwtAuthStoredRes: toJWTAuthStoredRes(config.Auth), JWKSCACert: config.JWKSCACert, PublicKeys: publicKeys}
}

type jwtConfigAudit struct {
	IdentityID              string             `json:"identityId"`
	ConfigurationType       string             `json:"configurationType"`
	JWKSURL                 string             `json:"jwksUrl"`
	JWKSCACert              string             `json:"jwksCaCert"`
	PublicKeys              []string           `json:"publicKeys"`
	BoundIssuer             string             `json:"boundIssuer"`
	BoundAudiences          string             `json:"boundAudiences"`
	BoundClaims             map[string]string  `json:"boundClaims"`
	BoundSubject            string             `json:"boundSubject"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
}

func jwtConfigMetadata(config *service.JWTConfig) jwtConfigAudit {
	res := toJWTAuthRes(config)
	return jwtConfigAudit{
		IdentityID: res.IdentityID.String(), ConfigurationType: res.ConfigurationType, JWKSURL: res.JWKSURL,
		JWKSCACert: res.JWKSCACert, PublicKeys: res.PublicKeys, BoundIssuer: res.BoundIssuer,
		BoundAudiences: res.BoundAudiences, BoundClaims: res.BoundClaims, BoundSubject: res.BoundSubject,
		AccessTokenTTL: res.AccessTokenTTL, AccessTokenMaxTTL: res.AccessTokenMaxTTL,
		AccessTokenTrustedIPs: res.AccessTokenTrustedIPs, AccessTokenNumUsesLimit: res.AccessTokenNumUsesLimit,
	}
}

// validateBoundClaims bounds a bound claims object and rewrites each value to its stored spelling.
func validateBoundClaims(claims map[string]string) (map[string]string, error) {
	if len(claims) > maxPolicyClaimEntries {
		return nil, errutil.Invalid(fmt.Sprintf("At most %d claims are allowed", maxPolicyClaimEntries), "boundClaims")
	}
	formatted := make(map[string]string, len(claims))
	for key, value := range claims {
		if len(key) > maxPolicyFieldLength {
			return nil, errutil.Invalid(fmt.Sprintf("String must contain at most %d character(s)", maxPolicyFieldLength), "boundClaims", key)
		}
		if len(value) > maxPolicyClaimValueLength {
			return nil, errutil.Invalid(fmt.Sprintf("String must contain at most %d character(s)", maxPolicyClaimValueLength), "boundClaims", key)
		}
		formatted[key] = models.FormatPolicyValues(value)
	}
	return formatted, nil
}

// boundField trims a bound issuer, subject or audiences value and bounds it to its column.
func boundField(value *string, field string) (*string, error) {
	if value == nil {
		return nil, nil //nolint:nilnil // an omitted field stays omitted
	}
	clean := strings.TrimSpace(*value)
	if len(clean) > maxPolicyFieldLength {
		return nil, errutil.Invalid(fmt.Sprintf("String must contain at most %d character(s)", maxPolicyFieldLength), field)
	}
	return &clean, nil
}

// jwtKeySource is where a config's signing keys come from. Attach and update both send it whole.
type jwtKeySource struct {
	ConfigurationType string
	JWKSURL           string
	JWKSCACert        string
	PublicKeys        []string
}

// validateJWTConfigurationType refuses a body that names neither member of the key source union,
// which the TS schema reports alone, before any other field.
func validateJWTConfigurationType(configurationType string) error {
	switch models.JWTConfigurationType(configurationType) {
	case models.JWTConfigurationJWKS, models.JWTConfigurationStatic:
		return nil
	}
	return issue("invalid_union_discriminator", "Invalid discriminator value. Expected 'jwks' | 'static'", "configurationType")
}

// jwtKeySourceOf checks the key source against its configuration type: a JWKS config needs a URL,
// a static one at least one public key.
func jwtKeySourceOf(configurationType string, jwksURL, jwksCACert *string, publicKeys *[]string) (jwtKeySource, error) {
	source := jwtKeySource{ConfigurationType: configurationType, PublicKeys: []string{}}
	if jwksURL != nil {
		source.JWKSURL = strings.TrimSpace(*jwksURL)
	}
	if jwksCACert != nil {
		source.JWKSCACert = strings.TrimSpace(*jwksCACert)
	}
	if publicKeys != nil {
		source.PublicKeys = *publicKeys
	}
	switch models.JWTConfigurationType(configurationType) {
	case models.JWTConfigurationJWKS:
		if jwksURL == nil {
			return source, issue("invalid_type", "Required", "jwksUrl")
		}
		if parsed, err := url.Parse(source.JWKSURL); err != nil || parsed.Scheme == "" || parsed.Host == "" {
			return source, issue("invalid_string", "Invalid url", "jwksUrl")
		}
	case models.JWTConfigurationStatic:
		if len(source.PublicKeys) == 0 {
			return source, issue("too_small", "Array must contain at least 1 element(s)", "publicKeys")
		}
		for _, key := range source.PublicKeys {
			if key == "" {
				return source, issue("too_small", "String must contain at least 1 character(s)", "publicKeys")
			}
		}
	default:
		return source, issue("invalid_union_discriminator", "Invalid discriminator value. Expected 'jwks' | 'static'", "configurationType")
	}
	return source, nil
}

type (
	jwtLoginReq struct {
		Body struct {
			IdentityID       string  `json:"identityId" validate:"required" doc:"The ID of the machine identity to login."`
			JWT              string  `json:"jwt" validate:"required"`
			OrganizationSlug *string `json:"organizationSlug" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
		}
	}

	jwtGetReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to retrieve the auth method for."`
	}

	jwtRevokeReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to revoke the auth method for."`
	}

	jwtAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to attach the configuration onto."`
		Body       struct {
			ConfigurationType       string             `json:"configurationType" enum:"jwks,static" doc:"The configuration for validating JWTs. Must be one of: 'jwks', 'static'"`
			JWKSURL                 *string            `json:"jwksUrl" doc:"The URL of the JWKS endpoint. Required if configurationType is 'jwks'. This endpoint must serve JSON Web Key Sets (JWKS) containing the public keys used to verify JWT signatures."`
			JWKSCACert              *string            `json:"jwksCaCert" doc:"The PEM-encoded CA certificate for validating the TLS connection to the JWKS endpoint."`
			PublicKeys              *[]string          `json:"publicKeys" doc:"A list of PEM-encoded public keys used to verify JWT signatures. Required if configurationType is 'static'. Each key must be in RSA or ECDSA format and properly PEM-encoded with BEGIN/END markers."`
			BoundIssuer             *string            `json:"boundIssuer" doc:"The unique identifier of the JWT provider."`
			BoundAudiences          *string            `json:"boundAudiences" doc:"The list of intended recipients."`
			BoundClaims             *map[string]string `json:"boundClaims" doc:"The attributes that should be present in the JWT for it to be valid."`
			BoundSubject            *string            `json:"boundSubject" doc:"The expected principal that is the subject of the JWT."`
			AccessTokenTrustedIPs   *[]trustedIPInput  `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64             `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64             `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64             `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		}
	}

	jwtUpdateReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update the auth method for."`
		Body       struct {
			ConfigurationType       string             `json:"configurationType" enum:"jwks,static" doc:"The new configuration for validating JWTs. Must be one of: 'jwks', 'static'"`
			JWKSURL                 *string            `json:"jwksUrl" doc:"The new URL of the JWKS endpoint. This endpoint must serve JSON Web Key Sets (JWKS) containing the public keys used to verify JWT signatures."`
			JWKSCACert              *string            `json:"jwksCaCert" doc:"The new PEM-encoded CA certificate for validating the TLS connection to the JWKS endpoint."`
			PublicKeys              *[]string          `json:"publicKeys" doc:"A new list of PEM-encoded public keys used to verify JWT signatures. Each key must be in RSA or ECDSA format and properly PEM-encoded with BEGIN/END markers."`
			BoundIssuer             *string            `json:"boundIssuer" doc:"The new unique identifier of the JWT provider."`
			BoundAudiences          *string            `json:"boundAudiences" doc:"The new list of intended recipients."`
			BoundClaims             *map[string]string `json:"boundClaims" doc:"The new attributes that should be present in the JWT for it to be valid."`
			BoundSubject            *string            `json:"boundSubject" doc:"The new expected principal that is the subject of the JWT."`
			AccessTokenTrustedIPs   *[]trustedIPInput  `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The new IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64             `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The new lifetime for an access token in seconds. Set to 0 to use the max TTL instead, or the instance's maximum token age if the max TTL is also 0."`
			AccessTokenMaxTTL       *int64             `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The new maximum lifetime for an access token in seconds. Set to 0 for no maximum: the token can be renewed indefinitely."`
			AccessTokenNumUsesLimit *int64             `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The new maximum number of times that an access token can be used."`
		}
	}

	jwtAuthEnvelope struct {
		IdentityJWTAuth jwtAuthRes `json:"identityJwtAuth"`
	}

	jwtAuthStoredEnvelope struct {
		IdentityJWTAuth jwtAuthStoredRes `json:"identityJwtAuth"`
	}
)

func orEmpty(value *string) string {
	if value == nil {
		return ""
	}
	return *value
}

func (h *Handler) registerJWT(r *route.Router) {
	tags := []string{"JWT Auth"}
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[jwtLoginReq, tokenRes]{
		Method:      http.MethodPost,
		Path:        "/jwt-auth/login",
		OperationID: "loginWithJwtAuth",
		Description: "Login with JWT Auth for machine identity",
		Tags:        tags,
		RateLimit:   IdentityLoginLimit,
		Handler: func(ctx context.Context, req *jwtLoginReq) (*tokenRes, error) {
			if err := validateOrganizationSlug(req.Body.OrganizationSlug); err != nil {
				return nil, err
			}
			identityID := strings.TrimSpace(req.Body.IdentityID)
			if err := h.checkLoginLimit(ctx, identityID); err != nil {
				return nil, err
			}
			login, err := h.svc.LoginJWT(ctx, service.JWTLoginInput{
				IdentityID: identityID, JWT: strings.TrimSpace(req.Body.JWT), OrganizationSlug: req.Body.OrganizationSlug, Client: loginClient(ctx),
			})
			if err != nil {
				h.auditRefusedLogin(ctx, err, auditlog.EventTypeLoginIdentityJwtAuthFailed)
				return nil, err
			}
			h.auditLogin(ctx, login.Identity, auditlog.EventTypeLoginIdentityJwtAuth, struct {
				IdentityID            string `json:"identityId"`
				IdentityAccessTokenID string `json:"identityAccessTokenId"`
				IdentityJWTAuthID     string `json:"identityJwtAuthId"`
			}{login.Auth.IdentityID().String(), login.TokenID.String(), login.Auth.ID().String()})
			h.telemetry.RecordLogin(ctx, login.Identity.ID().String(), login.Identity.OrgID().String(), auth.IdentityAuthMethodJWT)
			return &tokenRes{
				AccessToken: login.AccessToken, TokenType: "Bearer", ExpiresIn: login.TokenTTL,
				AccessTokenMaxTTL: login.Auth.Record().Policy.MaxTTL,
			}, nil
		},
	})

	route.Register(r, route.Route[jwtAttachReq, jwtAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/jwt-auth/identities/{identityId}",
		OperationID: "attachJwtAuth",
		Description: "Attach JWT Auth configuration onto machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *jwtAttachReq) error {
			b := &req.Body
			if err := validateJWTConfigurationType(b.ConfigurationType); err != nil {
				return err
			}
			var claimsErr error
			if b.BoundClaims == nil {
				claimsErr = issue("invalid_type", "Required", "boundClaims")
			}
			if err := allIssues(claimsErr, validateTrustedIPs(b.AccessTokenTrustedIPs)); err != nil {
				return err
			}
			b.AccessTokenTTL, b.AccessTokenMaxTTL = orDefault(b.AccessTokenTTL, 2592000), orDefault(b.AccessTokenMaxTTL, 2592000)
			return nil
		},
		Handler: func(ctx context.Context, req *jwtAttachReq) (*jwtAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			source, err := jwtKeySourceOf(b.ConfigurationType, b.JWKSURL, b.JWKSCACert, b.PublicKeys)
			if err != nil {
				return nil, err
			}
			issuer, err := boundField(b.BoundIssuer, "boundIssuer")
			if err != nil {
				return nil, err
			}
			audiences, err := boundField(b.BoundAudiences, "boundAudiences")
			if err != nil {
				return nil, err
			}
			subject, err := boundField(b.BoundSubject, "boundSubject")
			if err != nil {
				return nil, err
			}
			claims, err := validateBoundClaims(*b.BoundClaims)
			if err != nil {
				return nil, err
			}
			ips := trustedIPs(b.AccessTokenTrustedIPs)
			if ips == nil {
				ips = defaultTrustedIPs
			}
			config, err := h.svc.AttachJWT(ctx, actor, &service.JWTAttachInput{
				IdentityID: strings.TrimSpace(req.IdentityID),
				Settings: service.JWTSettingsInput{
					ConfigurationType: source.ConfigurationType, JWKSURL: source.JWKSURL, JWKSCACert: source.JWKSCACert, PublicKeys: source.PublicKeys,
					BoundIssuer: orEmpty(issuer), BoundAudiences: models.FormatPolicyValues(orEmpty(audiences)),
					BoundClaims: claims, BoundSubject: orEmpty(subject),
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
				Type: auditlog.EventTypeAddIdentityJwtAuth, Metadata: jwtConfigMetadata(config),
			}})
			h.recordMethodTelemetry(ctx, telemetryAttached, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodJWT)
			return &jwtAuthEnvelope{IdentityJWTAuth: toJWTAuthRes(config)}, nil
		},
	})

	route.Register(r, route.Route[jwtUpdateReq, jwtAuthEnvelope]{
		Method:      http.MethodPatch,
		Path:        "/jwt-auth/identities/{identityId}",
		OperationID: "updateJwtAuth",
		Description: "Update JWT Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *jwtUpdateReq) error {
			if err := validateJWTConfigurationType(req.Body.ConfigurationType); err != nil {
				return err
			}
			return validateTrustedIPs(req.Body.AccessTokenTrustedIPs)
		},
		Handler: func(ctx context.Context, req *jwtUpdateReq) (*jwtAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			source, err := jwtKeySourceOf(b.ConfigurationType, b.JWKSURL, b.JWKSCACert, b.PublicKeys)
			if err != nil {
				return nil, err
			}
			in := service.JWTUpdateInput{
				IdentityID:        strings.TrimSpace(req.IdentityID),
				ConfigurationType: &source.ConfigurationType, JWKSURL: &source.JWKSURL, JWKSCACert: &source.JWKSCACert, PublicKeys: source.PublicKeys,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL,
					NumUsesLimit: b.AccessTokenNumUsesLimit, TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			}
			if in.BoundIssuer, err = boundField(b.BoundIssuer, "boundIssuer"); err != nil {
				return nil, err
			}
			if in.BoundAudiences, err = boundField(b.BoundAudiences, "boundAudiences"); err != nil {
				return nil, err
			}
			if in.BoundAudiences != nil {
				formatted := models.FormatPolicyValues(*in.BoundAudiences)
				in.BoundAudiences = &formatted
			}
			if in.BoundSubject, err = boundField(b.BoundSubject, "boundSubject"); err != nil {
				return nil, err
			}
			if b.BoundClaims != nil {
				if in.BoundClaims, err = validateBoundClaims(*b.BoundClaims); err != nil {
					return nil, err
				}
			}
			config, err := h.svc.UpdateJWT(ctx, actor, &in)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateIdentityJwtAuth, Metadata: jwtConfigMetadata(config),
			}})
			h.recordMethodTelemetry(ctx, telemetryUpdated, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodJWT)
			return &jwtAuthEnvelope{IdentityJWTAuth: toJWTAuthRes(config)}, nil
		},
	})

	route.Register(r, route.Route[jwtGetReq, jwtAuthEnvelope]{
		Method:      http.MethodGet,
		Path:        "/jwt-auth/identities/{identityId}",
		OperationID: "getJwtAuth",
		Description: "Retrieve JWT Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *jwtGetReq) (*jwtAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.GetJWT(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeGetIdentityJwtAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			return &jwtAuthEnvelope{IdentityJWTAuth: toJWTAuthRes(config)}, nil
		},
	})

	route.Register(r, route.Route[jwtRevokeReq, jwtAuthStoredEnvelope]{
		Method:      http.MethodDelete,
		Path:        "/jwt-auth/identities/{identityId}",
		OperationID: "deleteJwtAuth",
		Description: "Delete JWT Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *jwtRevokeReq) (*jwtAuthStoredEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.svc.RevokeJWT(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeRevokeIdentityJwtAuth, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
			}})
			h.recordMethodTelemetry(ctx, telemetryRevoked, config.Auth.IdentityID().String(), config.OrgID, auth.IdentityAuthMethodJWT)
			return &jwtAuthStoredEnvelope{IdentityJWTAuth: toJWTAuthStoredRes(config.Auth)}, nil
		},
	})
}
