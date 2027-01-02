package handler

import (
	"context"
	"encoding/json"
	"net/http"
	"net/url"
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

// spiffeTrustBundleRes is either profile's trust bundle: the static profile answers its bundle,
// the remote one its endpoint.
type spiffeTrustBundleRes struct {
	Profile                     string           `json:"profile" enum:"static,https_web_bundle"`
	Bundle                      *string          `json:"bundle,omitempty"`
	EndpointURL                 *string          `json:"endpointUrl,omitempty"`
	CACert                      *string          `json:"caCert,omitempty"`
	RefreshHintSeconds          *int             `json:"refreshHintSeconds,omitempty"`
	CachedBundleLastRefreshedAt *lastRefreshedAt `json:"cachedBundleLastRefreshedAt,omitempty"`
}

// lastRefreshedAt is null for a remote bundle that was never fetched, where the static profile
// has no such key at all.
type lastRefreshedAt struct {
	at *time.Time
}

func (l lastRefreshedAt) MarshalJSON() ([]byte, error) { return json.Marshal(l.at) }

type spiffeAuthRes struct {
	ID                      uuid.UUID            `json:"id"`
	IdentityID              uuid.UUID            `json:"identityId"`
	TrustDomain             string               `json:"trustDomain"`
	AllowedSPIFFEIDs        string               `json:"allowedSpiffeIds"`
	AllowedAudiences        string               `json:"allowedAudiences"`
	AccessTokenTTL          int64                `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64                `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int64                `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []iputil.TrustedIP   `json:"accessTokenTrustedIps"`
	CreatedAt               time.Time            `json:"createdAt"`
	UpdatedAt               time.Time            `json:"updatedAt"`
	TrustBundleDistribution spiffeTrustBundleRes `json:"trustBundleDistribution"`
}

func toSPIFFEAuthRes(config *service.SPIFFEConfig) spiffeAuthRes {
	rec := config.Auth.Record()
	bundle := spiffeTrustBundleRes{Profile: config.TrustBundle.Profile}
	if bundle.Profile == models.SPIFFEProfileStatic {
		bundle.Bundle = &config.TrustBundle.Bundle
	} else {
		bundle.EndpointURL, bundle.CACert = &config.TrustBundle.EndpointURL, &config.TrustBundle.CACert
		bundle.RefreshHintSeconds = &config.TrustBundle.RefreshHintSeconds
		bundle.CachedBundleLastRefreshedAt = &lastRefreshedAt{config.TrustBundle.CachedBundleLastRefreshedAt}
	}
	return spiffeAuthRes{
		ID: rec.ID, IdentityID: rec.IdentityID, TrustDomain: rec.TrustDomain,
		AllowedSPIFFEIDs: rec.AllowedSPIFFEIDs, AllowedAudiences: rec.AllowedAudiences,
		AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs),
		CreatedAt: rec.CreatedAt, UpdatedAt: rec.UpdatedAt, TrustBundleDistribution: bundle,
	}
}

type spiffeConfigAudit struct {
	IdentityID              string             `json:"identityId"`
	TrustDomain             string             `json:"trustDomain"`
	AllowedSPIFFEIDs        string             `json:"allowedSpiffeIds"`
	AllowedAudiences        string             `json:"allowedAudiences"`
	ConfigurationType       string             `json:"configurationType"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
}

func spiffeConfigMetadata(config *service.SPIFFEConfig) spiffeConfigAudit {
	rec := config.Auth.Record()
	return spiffeConfigAudit{
		IdentityID: rec.IdentityID.String(), TrustDomain: rec.TrustDomain, AllowedSPIFFEIDs: rec.AllowedSPIFFEIDs,
		AllowedAudiences: rec.AllowedAudiences, ConfigurationType: config.TrustBundle.Profile,
		AccessTokenTTL: rec.Policy.TTL, AccessTokenMaxTTL: rec.Policy.MaxTTL,
		AccessTokenTrustedIPs: auditTrustedIPs(rec.Policy.TrustedIPs), AccessTokenNumUsesLimit: rec.Policy.NumUsesLimit,
	}
}

type (
	spiffeLoginReq struct {
		Body struct {
			IdentityID       string  `json:"identityId" validate:"required" doc:"The ID of the machine identity to login."`
			JWT              string  `json:"jwt" validate:"required" doc:"The JWT-SVID token to authenticate with."`
			OrganizationSlug *string `json:"organizationSlug" doc:"When set, this will scope the login session to the specified sub-organization the machine identity has access to. If left empty, the session defaults to the organization where the machine identity was created in."`
		}
	}

	spiffeIdentityReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity."`
	}

	// spiffeTrustBundleInput is the trust bundle of either profile; which fields apply follows
	// from the profile.
	spiffeTrustBundleInput struct {
		Profile            string  `json:"profile" enum:"static,https_web_bundle" doc:"How the trust bundle is distributed: 'static' for a bundle uploaded here, 'https_web_bundle' for one fetched from a SPIFFE bundle endpoint."`
		Bundle             *string `json:"bundle" doc:"The SPIFFE trust bundle (JWKS) holding the JWT-SVID signing keys. Required for the 'static' profile."`
		EndpointURL        *string `json:"endpointUrl" doc:"The HTTPS URL of the SPIFFE bundle endpoint. Required for the 'https_web_bundle' profile."`
		CACert             *string `json:"caCert" doc:"The PEM-encoded CA certificate the bundle endpoint presents."`
		RefreshHintSeconds *int    `json:"refreshHintSeconds" doc:"How long a fetched bundle is used before it is fetched again, in seconds."`
	}

	spiffeAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to attach the configuration onto."`
		Body       struct {
			TrustDomain             *string                 `json:"trustDomain" validate:"required" doc:"The SPIFFE trust domain (e.g., 'prod.example.com')."`
			AllowedSPIFFEIDs        *string                 `json:"allowedSpiffeIds" validate:"required" doc:"The comma-separated list of allowed SPIFFE ID patterns. Supports glob matching."`
			AllowedAudiences        *string                 `json:"allowedAudiences" validate:"required" doc:"The comma-separated list of allowed audiences for JWT-SVID validation."`
			TrustBundleDistribution *spiffeTrustBundleInput `json:"trustBundleDistribution" validate:"required" doc:"Where the trust bundle comes from."`
			AccessTokenTrustedIPs   *[]trustedIPInput       `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64                  `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds."`
			AccessTokenMaxTTL       *int64                  `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds."`
			AccessTokenNumUsesLimit *int64                  `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		}
	}

	spiffeUpdateReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to update the auth method for."`
		Body       struct {
			TrustDomain             *string                 `json:"trustDomain" doc:"The new SPIFFE trust domain."`
			AllowedSPIFFEIDs        *string                 `json:"allowedSpiffeIds" doc:"The new comma-separated list of allowed SPIFFE ID patterns."`
			AllowedAudiences        *string                 `json:"allowedAudiences" doc:"The new comma-separated list of allowed audiences."`
			TrustBundleDistribution *spiffeTrustBundleInput `json:"trustBundleDistribution" doc:"The new trust bundle, replacing the stored one as a whole."`
			AccessTokenTrustedIPs   *[]trustedIPInput       `json:"accessTokenTrustedIps" validate:"omitempty,dive" doc:"The new IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64                  `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The new lifetime for an access token in seconds."`
			AccessTokenMaxTTL       *int64                  `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The new maximum lifetime for an access token in seconds."`
			AccessTokenNumUsesLimit *int64                  `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The new maximum number of times that an access token can be used."`
		}
	}

	spiffeAuthEnvelope struct {
		IdentitySPIFFEAuth spiffeAuthRes `json:"identitySpiffeAuth"`
	}
)

var trustDomainPattern = regexp.MustCompile(`^[a-zA-Z0-9]([a-zA-Z0-9.-]*[a-zA-Z0-9])?$`)

// normalizeSPIFFEFields trims the three text settings in place and respaces the comma separated
// ones as "a, b".
func normalizeSPIFFEFields(trustDomain, allowedIDs, allowedAudiences *string) error {
	if trustDomain != nil {
		*trustDomain = strings.TrimSpace(*trustDomain)
		if *trustDomain == "" {
			return errutil.Invalid("Trust domain is required", "trustDomain")
		}
		if !trustDomainPattern.MatchString(*trustDomain) {
			return errutil.Invalid("Invalid trust domain format", "trustDomain")
		}
	}
	if allowedIDs != nil {
		if strings.TrimSpace(*allowedIDs) == "" {
			return errutil.Invalid("At least one SPIFFE ID pattern is required", "allowedSpiffeIds")
		}
		*allowedIDs = joinCommaSeparated(*allowedIDs)
	}
	if allowedAudiences != nil {
		if strings.TrimSpace(*allowedAudiences) == "" {
			return errutil.Invalid("At least one audience is required", "allowedAudiences")
		}
		*allowedAudiences = joinCommaSeparated(*allowedAudiences)
	}
	return nil
}

func joinCommaSeparated(list string) string {
	var entries []string
	for _, entry := range strings.Split(list, ",") {
		if entry = strings.TrimSpace(entry); entry != "" {
			entries = append(entries, entry)
		}
	}
	return strings.Join(entries, ", ")
}

const defaultSPIFFERefreshHintSeconds = 3600

// trustBundle validates a trust bundle against its profile and returns it for the service.
func (in *spiffeTrustBundleInput) trustBundle() (*service.SPIFFETrustBundle, error) {
	const field = "trustBundleDistribution"
	switch in.Profile {
	case models.SPIFFEProfileStatic:
		if in.Bundle == nil {
			return nil, issue("invalid_type", "Required", field, "bundle")
		}
		if *in.Bundle == "" {
			return nil, issue("too_small", "String must contain at least 1 character(s)", field, "bundle")
		}
		return &service.SPIFFETrustBundle{Profile: in.Profile, Bundle: *in.Bundle}, nil
	case models.SPIFFEProfileHTTPSWebBundle:
		if in.EndpointURL == nil {
			return nil, issue("invalid_type", "Required", field, "endpointUrl")
		}
		endpoint := strings.TrimSpace(*in.EndpointURL)
		if parsed, err := url.Parse(endpoint); err != nil || parsed.Scheme == "" {
			return nil, issue("invalid_string", "Invalid url", field, "endpointUrl")
		}
		if !strings.HasPrefix(endpoint, "https://") {
			return nil, errutil.Invalid("Bundle endpoint URL must use HTTPS", field, "endpointUrl")
		}
		bundle := &service.SPIFFETrustBundle{Profile: in.Profile, EndpointURL: endpoint, RefreshHintSeconds: defaultSPIFFERefreshHintSeconds}
		if in.CACert != nil {
			bundle.CACert = *in.CACert
		}
		if in.RefreshHintSeconds != nil {
			if *in.RefreshHintSeconds < 0 {
				return nil, issue("too_small", "Number must be greater than or equal to 0", field, "refreshHintSeconds")
			}
			bundle.RefreshHintSeconds = *in.RefreshHintSeconds
		}
		return bundle, nil
	}
	return nil, issue("invalid_union_discriminator", "Invalid discriminator value. Expected 'static' | 'https_web_bundle'", field, "profile")
}

func (h *Handler) registerSPIFFE(r *route.Router) {
	tags := []string{"SPIFFE Auth"}
	manage := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)

	route.Register(r, route.Route[spiffeLoginReq, tokenRes]{
		Method:      http.MethodPost,
		Path:        "/spiffe-auth/login",
		OperationID: "loginWithSpiffeAuth",
		Description: "Login with SPIFFE Auth (JWT-SVID) for machine identity",
		Tags:        tags,
		RateLimit:   IdentityLoginLimit,
		Handler: func(ctx context.Context, req *spiffeLoginReq) (*tokenRes, error) {
			if err := validateOrganizationSlug(req.Body.OrganizationSlug); err != nil {
				return nil, err
			}
			identityID := strings.TrimSpace(req.Body.IdentityID)
			if err := h.checkLoginLimit(ctx, identityID); err != nil {
				return nil, err
			}
			login, err := h.svc.LoginSPIFFE(ctx, service.SPIFFELoginInput{
				IdentityID: identityID, JWT: strings.TrimSpace(req.Body.JWT),
				OrganizationSlug: req.Body.OrganizationSlug, Client: loginClient(ctx),
			})
			if err != nil {
				h.auditRefusedLogin(ctx, err, auditlog.EventTypeLoginIdentitySpiffeAuthFailed)
				return nil, err
			}
			h.auditLogin(ctx, login.Identity, auditlog.EventTypeLoginIdentitySpiffeAuth, struct {
				IdentityID            string `json:"identityId"`
				IdentityAccessTokenID string `json:"identityAccessTokenId"`
				IdentitySPIFFEAuthID  string `json:"identitySpiffeAuthId"`
			}{login.Auth.IdentityID().String(), login.TokenID.String(), login.Auth.ID().String()})
			return &tokenRes{
				AccessToken: login.AccessToken, TokenType: "Bearer", ExpiresIn: login.TokenTTL,
				AccessTokenMaxTTL: login.Auth.Record().Policy.MaxTTL,
			}, nil
		},
	})

	route.Register(r, route.Route[spiffeAttachReq, spiffeAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/spiffe-auth/identities/{identityId}",
		OperationID: "attachSpiffeAuth",
		Description: "Attach SPIFFE Auth configuration onto machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *spiffeAttachReq) error {
			b := &req.Body
			_, bundleErr := b.TrustBundleDistribution.trustBundle()
			return allIssues(
				normalizeSPIFFEFields(b.TrustDomain, b.AllowedSPIFFEIDs, b.AllowedAudiences),
				bundleErr,
				validateTrustedIPs(b.AccessTokenTrustedIPs),
			)
		},
		Handler: func(ctx context.Context, req *spiffeAttachReq) (*spiffeAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			bundle, err := b.TrustBundleDistribution.trustBundle()
			if err != nil {
				return nil, err
			}
			ips := trustedIPs(b.AccessTokenTrustedIPs)
			if ips == nil {
				ips = defaultTrustedIPs
			}
			config, err := h.svc.AttachSPIFFE(ctx, actor, &service.SPIFFEAttachInput{
				IdentityID:  strings.TrimSpace(req.IdentityID),
				TrustDomain: *b.TrustDomain, AllowedSPIFFEIDs: *b.AllowedSPIFFEIDs, AllowedAudiences: *b.AllowedAudiences,
				TrustBundle: *bundle,
				Policy: service.PolicyInput{
					TTL: orDefault(b.AccessTokenTTL, 2592000), MaxTTL: orDefault(b.AccessTokenMaxTTL, 2592000),
					NumUsesLimit: orDefault(b.AccessTokenNumUsesLimit, 0), TrustedIPs: ips,
				},
			})
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeAddIdentitySpiffeAuth, Metadata: spiffeConfigMetadata(config),
			}})
			return &spiffeAuthEnvelope{IdentitySPIFFEAuth: toSPIFFEAuthRes(config)}, nil
		},
	})

	route.Register(r, route.Route[spiffeUpdateReq, spiffeAuthEnvelope]{
		Method:      http.MethodPatch,
		Path:        "/spiffe-auth/identities/{identityId}",
		OperationID: "updateSpiffeAuth",
		Description: "Update SPIFFE Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Validate: func(_ context.Context, req *spiffeUpdateReq) error {
			b := &req.Body
			var bundleErr error
			if b.TrustBundleDistribution != nil {
				_, bundleErr = b.TrustBundleDistribution.trustBundle()
			}
			return allIssues(
				normalizeSPIFFEFields(b.TrustDomain, b.AllowedSPIFFEIDs, b.AllowedAudiences),
				bundleErr,
				validateTrustedIPs(b.AccessTokenTrustedIPs),
			)
		},
		Handler: func(ctx context.Context, req *spiffeUpdateReq) (*spiffeAuthEnvelope, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			b := &req.Body
			in := service.SPIFFEUpdateInput{
				IdentityID:  strings.TrimSpace(req.IdentityID),
				TrustDomain: b.TrustDomain, AllowedSPIFFEIDs: b.AllowedSPIFFEIDs, AllowedAudiences: b.AllowedAudiences,
				Policy: service.PolicyInput{
					TTL: b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL, NumUsesLimit: b.AccessTokenNumUsesLimit,
					TrustedIPs: trustedIPs(b.AccessTokenTrustedIPs),
				},
			}
			if b.TrustBundleDistribution != nil {
				if in.TrustBundle, err = b.TrustBundleDistribution.trustBundle(); err != nil {
					return nil, err
				}
			}
			config, err := h.svc.UpdateSPIFFE(ctx, actor, &in)
			if err != nil {
				return nil, err
			}
			h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
				Type: auditlog.EventTypeUpdateIdentitySpiffeAuth, Metadata: spiffeConfigMetadata(config),
			}})
			return &spiffeAuthEnvelope{IdentitySPIFFEAuth: toSPIFFEAuthRes(config)}, nil
		},
	})

	route.Register(r, route.Route[spiffeIdentityReq, spiffeAuthEnvelope]{
		Method:      http.MethodGet,
		Path:        "/spiffe-auth/identities/{identityId}",
		OperationID: "getSpiffeAuth",
		Description: "Retrieve SPIFFE Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.ReadLimit,
		Auth:        route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth),
		Handler: func(ctx context.Context, req *spiffeIdentityReq) (*spiffeAuthEnvelope, error) {
			return h.spiffeRead(ctx, auditlog.EventTypeGetIdentitySpiffeAuth, req.IdentityID, h.svc.GetSPIFFE)
		},
	})

	route.Register(r, route.Route[spiffeIdentityReq, spiffeAuthEnvelope]{
		Method:      http.MethodPost,
		Path:        "/spiffe-auth/identities/{identityId}/refresh-bundle",
		OperationID: "refreshSpiffeBundle",
		Description: "Force-refresh the cached SPIFFE trust bundle for a remote-configured machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *spiffeIdentityReq) (*spiffeAuthEnvelope, error) {
			return h.spiffeRead(ctx, auditlog.EventTypeRefreshIdentitySpiffeAuthBundle, strings.TrimSpace(req.IdentityID), h.svc.RefreshSPIFFEBundle)
		},
	})

	route.Register(r, route.Route[spiffeIdentityReq, spiffeAuthEnvelope]{
		Method:      http.MethodDelete,
		Path:        "/spiffe-auth/identities/{identityId}",
		OperationID: "deleteSpiffeAuth",
		Description: "Delete SPIFFE Auth configuration on machine identity",
		Tags:        tags,
		RateLimit:   route.WriteLimit,
		Auth:        manage,
		Handler: func(ctx context.Context, req *spiffeIdentityReq) (*spiffeAuthEnvelope, error) {
			return h.spiffeRead(ctx, auditlog.EventTypeRevokeIdentitySpiffeAuth, req.IdentityID, h.svc.RevokeSPIFFE)
		},
	})
}

// spiffeRead runs one of the use cases that take only the identity and are audited by its ID.
func (h *Handler) spiffeRead(
	ctx context.Context, event auditlog.EventType, identityID string,
	useCase func(context.Context, *auth.Identity, string) (*service.SPIFFEConfig, error),
) (*spiffeAuthEnvelope, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	config, err := useCase(ctx, actor, identityID)
	if err != nil {
		return nil, err
	}
	h.recorder.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{
		Type: event, Metadata: identityIDAudit{config.Auth.IdentityID().String()},
	}})
	return &spiffeAuthEnvelope{IdentitySPIFFEAuth: toSPIFFEAuthRes(config)}, nil
}
