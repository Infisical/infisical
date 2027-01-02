package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	auditlog "github.com/infisical/api/internal/platform/audit"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/iputil"
)

// Telemetry records a product analytics event for the request's actor.
type Telemetry interface {
	Record(ctx context.Context, event, organizationID string, properties map[string]any)
}

const (
	ttlExceedsMaxTTLMessage = "Access Token TTL cannot be greater than Access Token Max TTL."
	defaultTokenTTL         = int64(2592000)
)

// ttlExceedsMaxTTL is the refusal of the TS schema refinement, which reports an empty path.
func ttlExceedsMaxTTL() error {
	return &errutil.ValidationError{Issues: []errutil.Issue{{Code: "custom", Message: ttlExceedsMaxTTLMessage, Path: []any{}}}}
}

// TokenAuthHandler serves the Token Auth routes.
// Spec: backend/src/domains/platform/machine-identities/ce/router/token-auth-router.ts.
type TokenAuthHandler struct {
	tokenAuth *service.TokenAuth
	audit     AuditRecorder
	telemetry Telemetry
}

func NewTokenAuthHandler(tokenAuth *service.TokenAuth, audit AuditRecorder, telemetry Telemetry) *TokenAuthHandler {
	return &TokenAuthHandler{tokenAuth: tokenAuth, audit: audit, telemetry: telemetry}
}

// TrustedIPInput is one entry of a trusted IP list in a request body.
type TrustedIPInput struct {
	IPAddress string `json:"ipAddress" validate:"max=64"`
}

// TokenAuthConfig is the wire shape (IdentityTokenAuthsSchema).
type TokenAuthConfig struct {
	ID                      string             `json:"id"`
	AccessTokenTTL          int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL       int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit int64              `json:"accessTokenNumUsesLimit"`
	AccessTokenTrustedIPs   []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	CreatedAt               time.Time          `json:"createdAt"`
	UpdatedAt               time.Time          `json:"updatedAt"`
	IdentityID              string             `json:"identityId"`
	AccessTokenPeriod       int64              `json:"accessTokenPeriod"`
}

// AccessToken is the wire shape (IdentityAccessTokensSchema).
type AccessToken struct {
	ID                       string     `json:"id"`
	AccessTokenTTL           int64      `json:"accessTokenTTL"`
	AccessTokenMaxTTL        int64      `json:"accessTokenMaxTTL"`
	AccessTokenNumUses       int64      `json:"accessTokenNumUses"`
	AccessTokenNumUsesLimit  int64      `json:"accessTokenNumUsesLimit"`
	AccessTokenLastUsedAt    *time.Time `json:"accessTokenLastUsedAt"`
	AccessTokenLastRenewedAt *time.Time `json:"accessTokenLastRenewedAt"`
	IsAccessTokenRevoked     bool       `json:"isAccessTokenRevoked"`
	IdentityUAClientSecretID *string    `json:"identityUAClientSecretId"`
	IdentityID               string     `json:"identityId"`
	CreatedAt                time.Time  `json:"createdAt"`
	UpdatedAt                time.Time  `json:"updatedAt"`
	Name                     *string    `json:"name"`
	AuthMethod               string     `json:"authMethod"`
	AccessTokenPeriod        int64      `json:"accessTokenPeriod"`
	SubOrganizationID        *string    `json:"subOrganizationId"`
}

func toTokenAuthConfig(tokenAuth *models.TokenAuth) TokenAuthConfig {
	policy := tokenAuth.Policy()
	return TokenAuthConfig{
		ID: tokenAuth.ID(), IdentityID: tokenAuth.IdentityID(),
		AccessTokenTTL: policy.TTL(), AccessTokenMaxTTL: policy.MaxTTL(), AccessTokenNumUsesLimit: policy.NumUsesLimit(),
		AccessTokenPeriod: policy.Period(), AccessTokenTrustedIPs: policy.TrustedIPs(),
		CreatedAt: tokenAuth.CreatedAt(), UpdatedAt: tokenAuth.UpdatedAt(),
	}
}

func toAccessToken(token *models.AccessToken) AccessToken {
	t := token.Record()
	return AccessToken{
		ID: t.ID, IdentityID: t.IdentityID, AuthMethod: string(t.AuthMethod), SubOrganizationID: t.SubOrganizationID, Name: t.Name,
		AccessTokenTTL: t.TTL, AccessTokenMaxTTL: t.MaxTTL, AccessTokenNumUses: t.NumUses, AccessTokenNumUsesLimit: t.NumUsesLimit,
		AccessTokenPeriod: t.Period, AccessTokenLastUsedAt: t.LastUsedAt, AccessTokenLastRenewedAt: t.LastRenewedAt,
		IsAccessTokenRevoked: t.Revoked, IdentityUAClientSecretID: t.ClientSecretID, CreatedAt: t.CreatedAt, UpdatedAt: t.UpdatedAt,
	}
}

func auditTrustedIPs(ips []iputil.TrustedIP) []auditlog.TrustedIp {
	out := make([]auditlog.TrustedIp, len(ips))
	for i, ip := range ips {
		out[i] = auditlog.TrustedIp{IPAddress: ip.IPAddress, Type: string(ip.Type)}
		if ip.Prefix != nil {
			out[i].Prefix = *ip.Prefix
		}
	}
	return out
}

func trustedIPAddresses(ips []TrustedIPInput) []string {
	if ips == nil {
		return nil
	}
	out := make([]string, len(ips))
	for i, ip := range ips {
		out[i] = strings.TrimSpace(ip.IPAddress)
	}
	return out
}

type (
	tokenAuthIdentityReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity."`
	}
	tokenAuthConfigRes struct {
		IdentityTokenAuth TokenAuthConfig `json:"identityTokenAuth"`
	}
	tokenAuthAttachReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to attach the configuration onto."`
		Body       struct {
			AccessTokenTrustedIPs   []TrustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,min=1,max=1000,dive" doc:"The IPs or CIDR ranges that access tokens can be used from."`
			AccessTokenTTL          *int64           `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds."`
			AccessTokenMaxTTL       *int64           `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds."`
			AccessTokenNumUsesLimit *int64           `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		}
	}
	tokenAuthCreateTokenReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to create the token for."`
		Body       struct {
			Name             *string `json:"name" validate:"omitempty,max=255" doc:"The name of the token to create."`
			OrganizationSlug *string `json:"organizationSlug,omitempty" doc:"The sub organization slug to scope the token to."`
		}
	}
	tokenAuthCreateTokenRes struct {
		AccessTokenRes
		TokenData AccessToken `json:"tokenData"`
	}
	tokenAuthListTokensReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to list token metadata for."`
		Offset     int    `query:"offset" default:"0" validate:"min=0" doc:"The offset to start from."`
		Limit      int    `query:"limit" default:"20" validate:"min=1,max=100" doc:"The number of tokens to return."`
	}
	tokenAuthListTokensRes struct {
		Tokens     []AccessToken `json:"tokens"`
		TotalCount int           `json:"totalCount"`
	}
	tokenAuthIdentityTokenReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to get the token for."`
		TokenID    string `path:"tokenId" doc:"The ID of the token to get metadata for."`
	}
	tokenAuthTokenReq struct {
		TokenID string `path:"tokenId" doc:"The ID of the token."`
	}
	tokenAuthTokenRes struct {
		Token AccessToken `json:"token"`
	}
	tokenAuthUpdateTokenReq struct {
		TokenID string `path:"tokenId" doc:"The ID of the token to update metadata for."`
		Body    struct {
			Name *string `json:"name" validate:"omitempty,max=255" doc:"The name of the token to update to."`
		}
	}
)

func (h *TokenAuthHandler) record(ctx context.Context, actor *auth.Identity, eventType auditlog.EventType, metadata any) {
	h.audit.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{Type: eventType, Metadata: metadata}})
}

func (h *TokenAuthHandler) authMethodTelemetry(ctx context.Context, event string, config *service.TokenAuthConfig) {
	h.telemetry.Record(ctx, event, config.OrgID, map[string]any{
		"identityId": config.TokenAuth.IdentityID(), "orgId": config.OrgID, "authMethod": string(auth.IdentityAuthMethodToken),
	})
}

// Register mounts the routes; the caller supplies the /api/v1/auth prefix.
func (h *TokenAuthHandler) Register(r *route.Router) {
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"Token Auth"}

	route.Register(r, route.Route[tokenAuthAttachReq, tokenAuthConfigRes]{
		Method: http.MethodPost, Path: "/token-auth/identities/{identityId}",
		OperationID: "attachTokenAuth", Tags: tags, Description: "Attach Token Auth configuration onto machine identity",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *tokenAuthAttachReq) (*tokenAuthConfigRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			body := req.Body
			ttl, maxTTL, numUsesLimit := defaultTokenTTL, defaultTokenTTL, int64(0)
			if body.AccessTokenTTL != nil {
				ttl = *body.AccessTokenTTL
			}
			if body.AccessTokenMaxTTL != nil {
				maxTTL = *body.AccessTokenMaxTTL
			}
			if body.AccessTokenNumUsesLimit != nil {
				numUsesLimit = *body.AccessTokenNumUsesLimit
			}
			if maxTTL != 0 && ttl > maxTTL {
				return nil, ttlExceedsMaxTTL()
			}
			trustedIPs := []string{"0.0.0.0/0", "::/0"}
			if body.AccessTokenTrustedIPs != nil {
				trustedIPs = trustedIPAddresses(body.AccessTokenTrustedIPs)
			}
			config, err := h.tokenAuth.Attach(ctx, actor, service.TokenAuthSettings{
				IdentityID: strings.TrimSpace(req.IdentityID), TTL: &ttl, MaxTTL: &maxTTL, NumUsesLimit: &numUsesLimit, TrustedIPs: trustedIPs,
			})
			if err != nil {
				return nil, err
			}
			policy := config.TokenAuth.Policy()
			h.record(ctx, actor, auditlog.EventTypeAddIdentityTokenAuth, auditlog.AddIdentityTokenAuthEventMetadata{
				IdentityID: config.TokenAuth.IdentityID(), AccessTokenTTL: int(policy.TTL()), AccessTokenMaxTTL: int(policy.MaxTTL()),
				AccessTokenNumUsesLimit: int(policy.NumUsesLimit()), AccessTokenTrustedIPs: auditTrustedIPs(policy.TrustedIPs()),
			})
			h.authMethodTelemetry(ctx, "Machine Identity Auth Method Attached", config)
			return &tokenAuthConfigRes{IdentityTokenAuth: toTokenAuthConfig(config.TokenAuth)}, nil
		},
	})

	route.Register(r, route.Route[tokenAuthAttachReq, tokenAuthConfigRes]{
		Method: http.MethodPatch, Path: "/token-auth/identities/{identityId}",
		OperationID: "updateTokenAuth", Tags: tags, Description: "Update Token Auth configuration on machine identity",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *tokenAuthAttachReq) (*tokenAuthConfigRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			body := req.Body
			// Zero counts as absent here, as in the TS refinement; the service checks the pair against the stored config.
			if body.AccessTokenTTL != nil && body.AccessTokenMaxTTL != nil && *body.AccessTokenMaxTTL != 0 &&
				*body.AccessTokenTTL > *body.AccessTokenMaxTTL {
				return nil, ttlExceedsMaxTTL()
			}
			config, err := h.tokenAuth.Update(ctx, actor, service.TokenAuthSettings{
				IdentityID: req.IdentityID, TTL: body.AccessTokenTTL, MaxTTL: body.AccessTokenMaxTTL,
				NumUsesLimit: body.AccessTokenNumUsesLimit, TrustedIPs: trustedIPAddresses(body.AccessTokenTrustedIPs),
			})
			if err != nil {
				return nil, err
			}
			policy := config.TokenAuth.Policy()
			ttl, maxTTL, numUsesLimit := int(policy.TTL()), int(policy.MaxTTL()), int(policy.NumUsesLimit())
			h.record(ctx, actor, auditlog.EventTypeUpdateIdentityTokenAuth, auditlog.UpdateIdentityTokenAuthEventMetadata{
				IdentityID: config.TokenAuth.IdentityID(), AccessTokenTTL: &ttl, AccessTokenMaxTTL: &maxTTL,
				AccessTokenNumUsesLimit: &numUsesLimit, AccessTokenTrustedIPs: auditTrustedIPs(policy.TrustedIPs()),
			})
			h.authMethodTelemetry(ctx, "Machine Identity Auth Method Updated", config)
			return &tokenAuthConfigRes{IdentityTokenAuth: toTokenAuthConfig(config.TokenAuth)}, nil
		},
	})

	route.Register(r, route.Route[tokenAuthIdentityReq, tokenAuthConfigRes]{
		Method: http.MethodGet, Path: "/token-auth/identities/{identityId}",
		OperationID: "getTokenAuth", Tags: tags, Description: "Retrieve Token Auth configuration on machine identity",
		RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *tokenAuthIdentityReq) (*tokenAuthConfigRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.tokenAuth.Get(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeGetIdentityTokenAuth, auditlog.GetIdentityTokenAuthEventMetadata{IdentityID: config.TokenAuth.IdentityID()})
			return &tokenAuthConfigRes{IdentityTokenAuth: toTokenAuthConfig(config.TokenAuth)}, nil
		},
	})

	route.Register(r, route.Route[tokenAuthIdentityReq, tokenAuthConfigRes]{
		Method: http.MethodDelete, Path: "/token-auth/identities/{identityId}",
		OperationID: "deleteTokenAuth", Tags: tags, Description: "Delete Token Auth configuration on machine identity",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *tokenAuthIdentityReq) (*tokenAuthConfigRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.tokenAuth.Revoke(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeRevokeIdentityTokenAuth, auditlog.DeleteIdentityTokenAuthEventMetadata{IdentityID: config.TokenAuth.IdentityID()})
			h.authMethodTelemetry(ctx, "Machine Identity Auth Method Revoked", config)
			return &tokenAuthConfigRes{IdentityTokenAuth: toTokenAuthConfig(config.TokenAuth)}, nil
		},
	})

	route.Register(r, route.Route[tokenAuthCreateTokenReq, tokenAuthCreateTokenRes]{
		Method: http.MethodPost, Path: "/token-auth/identities/{identityId}/tokens",
		OperationID: "createTokenAuthToken", Tags: tags, Description: "Create token for machine identity with Token Auth",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *tokenAuthCreateTokenReq) (*tokenAuthCreateTokenRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			organizationSlug, err := optionalSlug(req.Body.OrganizationSlug, "organizationSlug")
			if err != nil {
				return nil, err
			}
			created, err := h.tokenAuth.CreateToken(ctx, actor, service.CreateTokenInput{
				IdentityID: req.IdentityID, Name: req.Body.Name, OrganizationSlug: organizationSlug,
			})
			if err != nil {
				return nil, err
			}
			identityID := created.TokenAuth.IdentityID()
			h.record(ctx, actor, auditlog.EventTypeCreateTokenIdentityTokenAuth, auditlog.CreateTokenIdentityTokenAuthEventMetadata{
				IdentityID: identityID, IdentityAccessTokenID: created.Token.ID(),
			})
			orgID := created.Identity.OrgID()
			h.telemetry.Record(ctx, "Machine Identity Token Created", orgID, map[string]any{"identityId": identityID, "orgId": orgID})
			return &tokenAuthCreateTokenRes{
				AccessTokenRes: AccessTokenRes{
					AccessToken: created.AccessToken, TokenType: "Bearer",
					ExpiresIn: created.Token.TTL(), AccessTokenMaxTTL: created.TokenAuth.Policy().MaxTTL(),
				},
				TokenData: toAccessToken(created.Token),
			}, nil
		},
	})

	route.Register(r, route.Route[tokenAuthListTokensReq, tokenAuthListTokensRes]{
		Method: http.MethodGet, Path: "/token-auth/identities/{identityId}/tokens",
		OperationID: "getTokenAuthTokens", Tags: tags, Description: "Get tokens for machine identity with Token Auth",
		RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *tokenAuthListTokensReq) (*tokenAuthListTokensRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			listed, err := h.tokenAuth.ListTokens(ctx, actor, req.IdentityID, req.Offset, req.Limit)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeGetTokensIdentityTokenAuth, auditlog.GetTokensIdentityTokenAuthEventMetadata{IdentityID: req.IdentityID})
			res := &tokenAuthListTokensRes{Tokens: make([]AccessToken, len(listed.Tokens)), TotalCount: listed.TotalCount}
			for i, token := range listed.Tokens {
				res.Tokens[i] = toAccessToken(token)
			}
			return res, nil
		},
	})

	// The identity in the path is ignored: the token alone names its identity.
	route.Register(r, route.Route[tokenAuthIdentityTokenReq, tokenAuthTokenRes]{
		Method: http.MethodGet, Path: "/token-auth/identities/{identityId}/tokens/{tokenId}",
		OperationID: "getTokenAuthTokenByIdDeprecated", Tags: tags, Description: "Get token for machine identity with Token Auth",
		RateLimit: route.ReadLimit, Auth: read, Hidden: true,
		Handler: func(ctx context.Context, req *tokenAuthIdentityTokenReq) (*tokenAuthTokenRes, error) {
			return h.getToken(ctx, req.TokenID)
		},
	})

	route.Register(r, route.Route[tokenAuthTokenReq, tokenAuthTokenRes]{
		Method: http.MethodGet, Path: "/token-auth/tokens/{tokenId}",
		OperationID: "getTokenAuthTokenById", Tags: tags, Description: "Get token for machine identity with Token Auth",
		RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *tokenAuthTokenReq) (*tokenAuthTokenRes, error) {
			return h.getToken(ctx, req.TokenID)
		},
	})

	route.Register(r, route.Route[tokenAuthUpdateTokenReq, tokenAuthTokenRes]{
		Method: http.MethodPatch, Path: "/token-auth/tokens/{tokenId}",
		OperationID: "updateTokenAuthToken", Tags: tags, Description: "Update token for machine identity with Token Auth",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *tokenAuthUpdateTokenReq) (*tokenAuthTokenRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			updated, err := h.tokenAuth.UpdateToken(ctx, actor, req.TokenID, req.Body.Name)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeUpdateTokenIdentityTokenAuth, auditlog.UpdateTokenIdentityTokenAuthEventMetadata{
				IdentityID: updated.Token.IdentityID(), TokenID: updated.Token.ID(), Name: req.Body.Name,
			})
			return &tokenAuthTokenRes{Token: toAccessToken(updated.Token)}, nil
		},
	})

	route.Register(r, route.Route[tokenAuthTokenReq, messageRes]{
		Method: http.MethodPost, Path: "/token-auth/tokens/{tokenId}/revoke",
		OperationID: "revokeTokenAuthToken", Tags: tags, Description: "Revoke token for machine identity with Token Auth",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *tokenAuthTokenReq) (*messageRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			revoked, err := h.tokenAuth.RevokeToken(ctx, actor, req.TokenID)
			if err != nil {
				return nil, err
			}
			orgID := actor.OrgID.String()
			h.telemetry.Record(ctx, "Machine Identity Token Revoked", orgID, map[string]any{"identityId": revoked.Token.IdentityID(), "orgId": orgID})
			return &messageRes{Message: "Successfully revoked access token"}, nil
		},
	})
}

func (h *TokenAuthHandler) getToken(ctx context.Context, tokenID string) (*tokenAuthTokenRes, error) {
	actor, err := auth.IdentityFromContext(ctx)
	if err != nil {
		return nil, err
	}
	found, err := h.tokenAuth.GetToken(ctx, actor, tokenID)
	if err != nil {
		return nil, err
	}
	h.record(ctx, actor, auditlog.EventTypeGetTokenIdentityTokenAuth, auditlog.GetTokenIdentityTokenAuthEventMetadata{
		IdentityID: found.Token.IdentityID(), IdentityName: found.Identity.Name(), TokenID: found.Token.ID(),
	})
	return &tokenAuthTokenRes{Token: toAccessToken(found.Token)}, nil
}
