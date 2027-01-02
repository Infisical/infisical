package handler

import (
	"context"
	"net/http"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/machineidentity/models"
	"github.com/infisical/api/internal/domain/platform/machineidentity/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/iputil"

	auditlog "github.com/infisical/api/internal/platform/audit"
)

// UniversalAuthAdminHandler serves the Universal Auth configuration, client secret and lockout routes.
// Spec: backend/src/domains/platform/machine-identities/ce/router/universal-auth-router.ts.
type UniversalAuthAdminHandler struct {
	universalAuth *service.UniversalAuth
	audit         AuditRecorder
	telemetry     Telemetry
}

func NewUniversalAuthAdminHandler(universalAuth *service.UniversalAuth, audit AuditRecorder, telemetry Telemetry) *UniversalAuthAdminHandler {
	return &UniversalAuthAdminHandler{universalAuth: universalAuth, audit: audit, telemetry: telemetry}
}

// UniversalAuthConfig is the wire shape (IdentityUniversalAuthsSchema).
type UniversalAuthConfig struct {
	ID                         string             `json:"id"`
	ClientID                   string             `json:"clientId"`
	AccessTokenTTL             int64              `json:"accessTokenTTL"`
	AccessTokenMaxTTL          int64              `json:"accessTokenMaxTTL"`
	AccessTokenNumUsesLimit    int64              `json:"accessTokenNumUsesLimit"`
	ClientSecretTrustedIPs     []iputil.TrustedIP `json:"clientSecretTrustedIps"`
	AccessTokenTrustedIPs      []iputil.TrustedIP `json:"accessTokenTrustedIps"`
	CreatedAt                  time.Time          `json:"createdAt"`
	UpdatedAt                  time.Time          `json:"updatedAt"`
	IdentityID                 string             `json:"identityId"`
	AccessTokenPeriod          int64              `json:"accessTokenPeriod"`
	LockoutEnabled             bool               `json:"lockoutEnabled"`
	LockoutThreshold           int64              `json:"lockoutThreshold"`
	LockoutDurationSeconds     int64              `json:"lockoutDurationSeconds"`
	LockoutCounterResetSeconds int64              `json:"lockoutCounterResetSeconds"`
}

// ClientSecret is the wire shape of a client secret without its hash.
type ClientSecret struct {
	ID                       string    `json:"id"`
	CreatedAt                time.Time `json:"createdAt"`
	UpdatedAt                time.Time `json:"updatedAt"`
	Description              string    `json:"description"`
	ClientSecretPrefix       string    `json:"clientSecretPrefix"`
	ClientSecretNumUses      int64     `json:"clientSecretNumUses"`
	ClientSecretNumUsesLimit int64     `json:"clientSecretNumUsesLimit"`
	ClientSecretTTL          int64     `json:"clientSecretTTL"`
	IdentityUAID             string    `json:"identityUAId"`
	IsClientSecretRevoked    bool      `json:"isClientSecretRevoked"`
}

func toUniversalAuthConfig(universalAuth *models.UniversalAuth) UniversalAuthConfig {
	r := universalAuth.Record()
	policy := universalAuth.Policy()
	return UniversalAuthConfig{
		ID: r.ID, ClientID: r.ClientID, IdentityID: r.IdentityID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt,
		AccessTokenTTL: policy.TTL(), AccessTokenMaxTTL: policy.MaxTTL(), AccessTokenNumUsesLimit: policy.NumUsesLimit(),
		AccessTokenPeriod: policy.Period(), AccessTokenTrustedIPs: policy.TrustedIPs(), ClientSecretTrustedIPs: r.ClientSecretTrustedIPs,
		LockoutEnabled: r.Lockout.Enabled, LockoutThreshold: r.Lockout.Threshold,
		LockoutDurationSeconds: r.Lockout.DurationSeconds, LockoutCounterResetSeconds: r.Lockout.CounterResetSeconds,
	}
}

func toClientSecret(clientSecret *models.ClientSecret) ClientSecret {
	r := clientSecret.Record()
	return ClientSecret{
		ID: r.ID, CreatedAt: r.CreatedAt, UpdatedAt: r.UpdatedAt, Description: r.Description, ClientSecretPrefix: r.Prefix,
		ClientSecretNumUses: r.NumUses, ClientSecretNumUsesLimit: r.NumUsesLimit, ClientSecretTTL: r.TTL,
		IdentityUAID: r.UniversalAuthID, IsClientSecretRevoked: r.Revoked,
	}
}

type (
	universalAuthIdentityReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity."`
	}
	universalAuthConfigRes struct {
		IdentityUniversalAuth UniversalAuthConfig `json:"identityUniversalAuth"`
	}
	// universalAuthSettingsBody is the body of attach and update; attach fills the absent fields with defaults.
	universalAuthSettingsBody struct {
		ClientSecretTrustedIPs     []TrustedIPInput `json:"clientSecretTrustedIps" validate:"omitempty,min=1,max=1000,dive" doc:"A list of IPs or CIDR ranges that the Client Secret can be used from together with the Client ID to get back an access token."`
		AccessTokenTrustedIPs      []TrustedIPInput `json:"accessTokenTrustedIps" validate:"omitempty,min=1,max=1000,dive" doc:"A list of IPs or CIDR ranges that access tokens can be used from."`
		AccessTokenTTL             *int64           `json:"accessTokenTTL" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for an access token in seconds."`
		AccessTokenMaxTTL          *int64           `json:"accessTokenMaxTTL" validate:"omitempty,min=0,max=315360000" doc:"The maximum lifetime for an access token in seconds."`
		AccessTokenNumUsesLimit    *int64           `json:"accessTokenNumUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that an access token can be used."`
		AccessTokenPeriod          *int64           `json:"accessTokenPeriod" validate:"omitempty,min=0,max=315360000" doc:"The period for an access token in seconds."`
		LockoutEnabled             *bool            `json:"lockoutEnabled" doc:"Whether the lockout feature is enabled."`
		LockoutThreshold           *int64           `json:"lockoutThreshold" validate:"omitempty,min=1,max=30" doc:"The amount of times login must fail before locking the identity auth method."`
		LockoutDurationSeconds     *int64           `json:"lockoutDurationSeconds" validate:"omitempty,min=30,max=86400" doc:"How long an identity auth method lockout lasts."`
		LockoutCounterResetSeconds *int64           `json:"lockoutCounterResetSeconds" validate:"omitempty,min=5,max=3600" doc:"How long to wait from the most recent failed login until resetting the lockout counter."`
	}
	universalAuthSettingsReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity."`
		Body       universalAuthSettingsBody
	}
	createClientSecretReq struct {
		IdentityID string `path:"identityId" doc:"The ID of the machine identity to create a client secret for."`
		Body       struct {
			Description  *string `json:"description" validate:"omitempty,max=255" doc:"The description of the client secret."`
			NumUsesLimit *int64  `json:"numUsesLimit" validate:"omitempty,min=0" doc:"The maximum number of times that the client secret can be used; a value of 0 implies infinite number of uses."`
			TTL          *int64  `json:"ttl" validate:"omitempty,min=0,max=315360000" doc:"The lifetime for the client secret in seconds."`
		}
	}
	createClientSecretRes struct {
		ClientSecret     string       `json:"clientSecret"`
		ClientSecretData ClientSecret `json:"clientSecretData"`
	}
	listClientSecretsRes struct {
		ClientSecretData []ClientSecret `json:"clientSecretData"`
	}
	clientSecretReq struct {
		IdentityID     string `path:"identityId" doc:"The ID of the machine identity."`
		ClientSecretID string `path:"clientSecretId" doc:"The ID of the client secret."`
	}
	clientSecretRes struct {
		ClientSecretData ClientSecret `json:"clientSecretData"`
	}
	clearLockoutsRes struct {
		Deleted int `json:"deleted"`
	}
)

func int64Or(v *int64, fallback int64) *int64 {
	if v == nil {
		return &fallback
	}
	return v
}

func (b *universalAuthSettingsBody) settings(identityID string) service.UniversalAuthSettings {
	return service.UniversalAuthSettings{
		IdentityID: identityID,
		TTL:        b.AccessTokenTTL, MaxTTL: b.AccessTokenMaxTTL, NumUsesLimit: b.AccessTokenNumUsesLimit, Period: b.AccessTokenPeriod,
		AccessTokenTrustedIPs: trustedIPAddresses(b.AccessTokenTrustedIPs), ClientSecretTrustedIPs: trustedIPAddresses(b.ClientSecretTrustedIPs),
		LockoutEnabled: b.LockoutEnabled, LockoutThreshold: b.LockoutThreshold,
		LockoutDurationSeconds: b.LockoutDurationSeconds, LockoutCounterResetSeconds: b.LockoutCounterResetSeconds,
	}
}

func (b *universalAuthSettingsBody) withAttachDefaults() {
	anyAddress := []TrustedIPInput{{IPAddress: "0.0.0.0/0"}, {IPAddress: "::/0"}}
	if b.ClientSecretTrustedIPs == nil {
		b.ClientSecretTrustedIPs = anyAddress
	}
	if b.AccessTokenTrustedIPs == nil {
		b.AccessTokenTrustedIPs = anyAddress
	}
	b.AccessTokenTTL = int64Or(b.AccessTokenTTL, defaultTokenTTL)
	b.AccessTokenMaxTTL = int64Or(b.AccessTokenMaxTTL, defaultTokenTTL)
	b.AccessTokenNumUsesLimit = int64Or(b.AccessTokenNumUsesLimit, 0)
	b.AccessTokenPeriod = int64Or(b.AccessTokenPeriod, 0)
	if b.LockoutEnabled == nil {
		enabled := true
		b.LockoutEnabled = &enabled
	}
	b.LockoutThreshold = int64Or(b.LockoutThreshold, 3)
	b.LockoutDurationSeconds = int64Or(b.LockoutDurationSeconds, 300)
	b.LockoutCounterResetSeconds = int64Or(b.LockoutCounterResetSeconds, 30)
}

func (h *UniversalAuthAdminHandler) record(ctx context.Context, actor *auth.Identity, eventType auditlog.EventType, metadata any) {
	h.audit.Record(ctx, actor, &auditlog.RecordInput{Event: auditlog.Event{Type: eventType, Metadata: metadata}})
}

func (h *UniversalAuthAdminHandler) authMethodTelemetry(ctx context.Context, event string, config *service.UniversalAuthConfig) {
	h.telemetry.Record(ctx, event, config.OrgID, map[string]any{
		"identityId": config.UniversalAuth.IdentityID(), "orgId": config.OrgID, "authMethod": string(auth.IdentityAuthMethodUniversal),
	})
}

func universalAuthAuditMetadata(universalAuth *models.UniversalAuth) auditlog.AddIdentityUniversalAuthEventMetadata {
	r := universalAuth.Record()
	policy := universalAuth.Policy()
	return auditlog.AddIdentityUniversalAuthEventMetadata{
		IdentityID: r.IdentityID, AccessTokenTTL: int(policy.TTL()), AccessTokenMaxTTL: int(policy.MaxTTL()),
		AccessTokenNumUsesLimit: int(policy.NumUsesLimit()), AccessTokenTrustedIPs: auditTrustedIPs(policy.TrustedIPs()),
		ClientSecretTrustedIPs: auditTrustedIPs(r.ClientSecretTrustedIPs), LockoutEnabled: r.Lockout.Enabled,
		LockoutThreshold: int(r.Lockout.Threshold), LockoutDurationSeconds: int(r.Lockout.DurationSeconds),
		LockoutCounterResetSeconds: int(r.Lockout.CounterResetSeconds),
	}
}

// Register mounts the routes; the caller supplies the /api/v1/auth prefix.
func (h *UniversalAuthAdminHandler) Register(r *route.Router) {
	write := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken)
	read := route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken, auth.AuthModeOAuth)
	tags := []string{"Universal Auth"}

	route.Register(r, route.Route[universalAuthSettingsReq, universalAuthConfigRes]{
		Method: http.MethodPost, Path: "/universal-auth/identities/{identityId}",
		OperationID: "attachUniversalAuth", Tags: tags, Description: "Attach Universal Auth configuration onto machine identity",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *universalAuthSettingsReq) (*universalAuthConfigRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			req.Body.withAttachDefaults()
			if maxTTL := *req.Body.AccessTokenMaxTTL; maxTTL != 0 && *req.Body.AccessTokenTTL > maxTTL {
				return nil, ttlExceedsMaxTTL()
			}
			config, err := h.universalAuth.Attach(ctx, actor, req.Body.settings(strings.TrimSpace(req.IdentityID)))
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeAddIdentityUniversalAuth, universalAuthAuditMetadata(config.UniversalAuth))
			h.authMethodTelemetry(ctx, "Machine Identity Auth Method Attached", config)
			return &universalAuthConfigRes{IdentityUniversalAuth: toUniversalAuthConfig(config.UniversalAuth)}, nil
		},
	})

	route.Register(r, route.Route[universalAuthSettingsReq, universalAuthConfigRes]{
		Method: http.MethodPatch, Path: "/universal-auth/identities/{identityId}",
		OperationID: "updateUniversalAuth", Tags: tags, Description: "Update Universal Auth configuration on machine identity",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *universalAuthSettingsReq) (*universalAuthConfigRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			// Zero counts as absent here, as in the TS refinement; the service checks the pair against the stored config.
			body := &req.Body
			if body.AccessTokenTTL != nil && body.AccessTokenMaxTTL != nil && *body.AccessTokenMaxTTL != 0 &&
				*body.AccessTokenTTL > *body.AccessTokenMaxTTL {
				return nil, ttlExceedsMaxTTL()
			}
			config, err := h.universalAuth.Update(ctx, actor, body.settings(req.IdentityID))
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeUpdateIdentityUniversalAuth, universalAuthAuditMetadata(config.UniversalAuth))
			h.authMethodTelemetry(ctx, "Machine Identity Auth Method Updated", config)
			return &universalAuthConfigRes{IdentityUniversalAuth: toUniversalAuthConfig(config.UniversalAuth)}, nil
		},
	})

	route.Register(r, route.Route[universalAuthIdentityReq, universalAuthConfigRes]{
		Method: http.MethodGet, Path: "/universal-auth/identities/{identityId}",
		OperationID: "getUniversalAuth", Tags: tags, Description: "Retrieve Universal Auth configuration on machine identity",
		RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *universalAuthIdentityReq) (*universalAuthConfigRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.universalAuth.Get(ctx, actor, strings.TrimSpace(req.IdentityID))
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeGetIdentityUniversalAuth, auditlog.GetIdentityUniversalAuthEventMetadata{IdentityID: config.UniversalAuth.IdentityID()})
			return &universalAuthConfigRes{IdentityUniversalAuth: toUniversalAuthConfig(config.UniversalAuth)}, nil
		},
	})

	route.Register(r, route.Route[universalAuthIdentityReq, universalAuthConfigRes]{
		Method: http.MethodDelete, Path: "/universal-auth/identities/{identityId}",
		OperationID: "deleteUniversalAuth", Tags: tags, Description: "Delete Universal Auth configuration on machine identity",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *universalAuthIdentityReq) (*universalAuthConfigRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			config, err := h.universalAuth.Revoke(ctx, actor, strings.TrimSpace(req.IdentityID))
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeRevokeIdentityUniversalAuth, auditlog.DeleteIdentityUniversalAuthEventMetadata{IdentityID: config.UniversalAuth.IdentityID()})
			h.authMethodTelemetry(ctx, "Machine Identity Auth Method Revoked", config)
			return &universalAuthConfigRes{IdentityUniversalAuth: toUniversalAuthConfig(config.UniversalAuth)}, nil
		},
	})

	route.Register(r, route.Route[createClientSecretReq, createClientSecretRes]{
		Method: http.MethodPost, Path: "/universal-auth/identities/{identityId}/client-secrets",
		OperationID: "createUniversalAuthClientSecret", Tags: tags, Description: "Create Universal Auth Client Secret for machine identity",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *createClientSecretReq) (*createClientSecretRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			in := service.CreateClientSecretInput{IdentityID: req.IdentityID}
			if req.Body.Description != nil {
				in.Description = strings.TrimSpace(*req.Body.Description)
			}
			if req.Body.NumUsesLimit != nil {
				in.NumUsesLimit = *req.Body.NumUsesLimit
			}
			if req.Body.TTL != nil {
				in.TTLSeconds = *req.Body.TTL
			}
			created, err := h.universalAuth.CreateClientSecret(ctx, actor, in)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeCreateIdentityUniversalAuthClientSecret, auditlog.CreateIdentityUniversalAuthClientSecretEventMetadata{
				IdentityID: req.IdentityID, ClientSecretID: created.ClientSecret.ID(),
			})
			h.telemetry.Record(ctx, "Machine Identity Client Secret Created", created.OrgID, map[string]any{"identityId": req.IdentityID, "orgId": created.OrgID})
			return &createClientSecretRes{ClientSecret: created.Secret, ClientSecretData: toClientSecret(created.ClientSecret)}, nil
		},
	})

	route.Register(r, route.Route[universalAuthIdentityReq, listClientSecretsRes]{
		Method: http.MethodGet, Path: "/universal-auth/identities/{identityId}/client-secrets",
		OperationID: "listUniversalAuthClientSecrets", Tags: tags, Description: "List Universal Auth Client Secrets for machine identity",
		RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *universalAuthIdentityReq) (*listClientSecretsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			clientSecrets, err := h.universalAuth.ListClientSecrets(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeGetIdentityUniversalAuthClientSecrets, auditlog.GetIdentityUniversalAuthClientSecretsEventMetadata{IdentityID: req.IdentityID})
			res := &listClientSecretsRes{ClientSecretData: make([]ClientSecret, len(clientSecrets))}
			for i, clientSecret := range clientSecrets {
				res.ClientSecretData[i] = toClientSecret(clientSecret)
			}
			return res, nil
		},
	})

	route.Register(r, route.Route[clientSecretReq, clientSecretRes]{
		Method: http.MethodGet, Path: "/universal-auth/identities/{identityId}/client-secrets/{clientSecretId}",
		OperationID: "getUniversalAuthClientSecret", Tags: tags, Description: "Get Universal Auth Client Secret for machine identity",
		RateLimit: route.ReadLimit, Auth: read,
		Handler: func(ctx context.Context, req *clientSecretReq) (*clientSecretRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			found, err := h.universalAuth.GetClientSecret(ctx, actor, req.IdentityID, req.ClientSecretID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeGetIdentityUniversalAuthClientSecretById, auditlog.GetIdentityUniversalAuthClientSecretByIdEventMetadata{
				IdentityID: found.IdentityID, ClientSecretID: found.ClientSecret.ID(),
			})
			return &clientSecretRes{ClientSecretData: toClientSecret(found.ClientSecret)}, nil
		},
	})

	route.Register(r, route.Route[clientSecretReq, clientSecretRes]{
		Method: http.MethodPost, Path: "/universal-auth/identities/{identityId}/client-secrets/{clientSecretId}/revoke",
		OperationID: "revokeUniversalAuthClientSecret", Tags: tags, Description: "Revoke Universal Auth Client Secrets for machine identity",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *clientSecretReq) (*clientSecretRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			revoked, err := h.universalAuth.RevokeClientSecret(ctx, actor, req.IdentityID, req.ClientSecretID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeRevokeIdentityUniversalAuthClientSecret, auditlog.RevokeIdentityUniversalAuthClientSecretEventMetadata{
				IdentityID: revoked.IdentityID, ClientSecretID: revoked.ClientSecret.ID(),
			})
			h.telemetry.Record(ctx, "Machine Identity Client Secret Revoked", revoked.OrgID, map[string]any{"identityId": revoked.IdentityID, "orgId": revoked.OrgID})
			return &clientSecretRes{ClientSecretData: toClientSecret(revoked.ClientSecret)}, nil
		},
	})

	route.Register(r, route.Route[universalAuthIdentityReq, clearLockoutsRes]{
		Method: http.MethodPost, Path: "/universal-auth/identities/{identityId}/clear-lockouts",
		OperationID: "clearUniversalAuthLockouts", Tags: tags, Description: "Clear Universal Auth Lockouts for machine identity",
		RateLimit: route.WriteLimit, Auth: write,
		Handler: func(ctx context.Context, req *universalAuthIdentityReq) (*clearLockoutsRes, error) {
			actor, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			cleared, err := h.universalAuth.ClearLockouts(ctx, actor, req.IdentityID)
			if err != nil {
				return nil, err
			}
			h.record(ctx, actor, auditlog.EventTypeClearIdentityUniversalAuthLockouts, auditlog.ClearIdentityUniversalAuthLockoutsEventMetadata{IdentityID: cleared.IdentityID})
			return &clearLockoutsRes{Deleted: cleared.Deleted}, nil
		},
	})
}
