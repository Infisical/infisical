// Package handler exposes the server admin console over HTTP.
// Spec: backend/src/server/routes/v1/admin-router.ts.
package handler

import (
	"context"
	"net/http"

	instanceconfigmodels "github.com/infisical/api/internal/domain/platform/instanceconfig/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/platform/validate"
)

type InstanceConfig interface {
	GetSettings(ctx context.Context) (*instanceconfigmodels.Settings, error)
	GetOverridableEnv(ctx context.Context) (*instanceconfigmodels.OverridableEnv, error)
}

// Authenticator resolves the caller of a public route; nil when the request carries no credential.
type Authenticator interface {
	Authenticate(ctx context.Context, r *http.Request) (*auth.Identity, error)
}

type UpdateCheck interface {
	AvailableUpdateVersion(ctx context.Context) string
}

type License interface {
	HasOfflineLicenseKey() bool
}

// Instance is what the environment says about this deployment.
type Instance struct {
	AllowCronJobTrigger                    bool
	FipsEnabled                            func() bool
	MaintenanceMode                        bool
	DisableSecretScanning                  bool
	KubernetesAutoFetchServiceAccountToken bool
	ParamsFolderSecretDetectionEnabled     bool
	ClickhouseAuditLogEnabled              bool
	InfraManagementEnabled                 bool
	HasInstanceSetupToken                  bool
	// MaxSecretsPerBatchRequest is nil when there is no limit.
	MaxSecretsPerBatchRequest *int
}

type Deps struct {
	InstanceConfig InstanceConfig
	AdminConsole   AdminConsole
	Authenticator  Authenticator
	UpdateCheck    UpdateCheck
	License        License
	Instance       Instance
	Cache          CacheAdmin
	Cron           CronTrigger
	Telemetry      Telemetry
}

type Handler struct {
	deps Deps
}

func New(deps Deps) *Handler { return &Handler{deps: deps} }

// adminConfig is the instance configuration. The fields marked omitempty are left out for callers
// who are not server admins.
type adminConfig struct {
	ID                         string                  `json:"id"`
	Initialized                *bool                   `json:"initialized"`
	AllowSignUp                *bool                   `json:"allowSignUp"`
	AllowedSignUpDomain        *string                 `json:"allowedSignUpDomain"`
	DefaultAuthOrgID           *string                 `json:"defaultAuthOrgId"`
	DefaultAuthOrgSlug         *string                 `json:"defaultAuthOrgSlug"`
	DefaultAuthOrgAuthEnforced *bool                   `json:"defaultAuthOrgAuthEnforced"`
	DefaultAuthOrgAuthMethod   *string                 `json:"defaultAuthOrgAuthMethod"`
	EnabledLoginMethods        []string                `json:"enabledLoginMethods"`
	AuthConsentContent         *string                 `json:"authConsentContent"`
	PageFrameContent           *string                 `json:"pageFrameContent"`
	AllowedStorageHostnames    []string                `json:"allowedStorageHostnames"`
	LatestAvailableVersion     *string                 `json:"latestAvailableVersion"`
	PasswordPolicy             validate.PasswordPolicy `json:"passwordPolicy"`
	PKCS12PasswordPolicy       validate.PasswordPolicy `json:"pkcs12PasswordPolicy"`
	IsPublicSecretSharingOff   bool                    `json:"isPublicSecretSharingDisabled"`
	V4RolloutPercentage        int                     `json:"v4RolloutPercentage"`
	IsClickhouseAuditLogOn     bool                    `json:"isClickhouseAuditLogEnabled"`
	IsInstanceSetupTokenNeeded bool                    `json:"isInstanceSetupTokenRequired"`
	MaxSecretsPerBatchRequest  *int                    `json:"maxSecretsPerBatchRequest"`

	FipsEnabled              *bool `json:"fipsEnabled,omitempty"`
	IsInfraManagementEnabled *bool `json:"isInfraManagementEnabled,omitempty"`

	InstanceID                             *string   `json:"instanceId,omitempty"`
	CreatedAt                              *string   `json:"createdAt,omitempty"`
	TrustLdapEmails                        **bool    `json:"trustLdapEmails,omitempty"`
	OnboardingCompleted                    *bool     `json:"onboardingCompleted,omitempty"`
	AdminIdentityIDs                       *[]string `json:"adminIdentityIds,omitempty"`
	IsMigrationModeOn                      *bool     `json:"isMigrationModeOn,omitempty"`
	IsSecretScanningDisabled               *bool     `json:"isSecretScanningDisabled,omitempty"`
	KubernetesAutoFetchServiceAccountToken *bool     `json:"kubernetesAutoFetchServiceAccountToken,omitempty"`
	ParamsFolderSecretDetectionEnabled     *bool     `json:"paramsFolderSecretDetectionEnabled,omitempty"`
	IsOfflineUsageReportsEnabled           *bool     `json:"isOfflineUsageReportsEnabled,omitempty"`
}

// jsISOTime is how JavaScript's Date serializes, milliseconds included.
const jsISOTime = "2006-01-02T15:04:05.000Z"

type getConfigRes struct {
	Config adminConfig `json:"config"`
}

func isServerAdmin(caller *auth.Identity) bool {
	return caller != nil && (caller.Actor == auth.ActorTypeUser || caller.Actor == auth.ActorTypeIdentity) && caller.IsSuperAdmin
}

func (h *Handler) getConfig(ctx context.Context, _ *route.Empty) (*getConfigRes, error) {
	caller, err := h.deps.Authenticator.Authenticate(ctx, route.Request(ctx))
	if err != nil {
		return nil, err
	}
	settings, err := h.deps.InstanceConfig.GetSettings(ctx)
	if err != nil {
		return nil, err
	}
	env, err := h.deps.InstanceConfig.GetOverridableEnv(ctx)
	if err != nil {
		return nil, err
	}
	instance := h.deps.Instance
	isInitialized := settings.Initialized != nil && *settings.Initialized

	config := adminConfig{
		ID:                         settings.ID.String(),
		Initialized:                settings.Initialized,
		AllowSignUp:                settings.AllowSignUp,
		AllowedSignUpDomain:        settings.AllowedSignUpDomain,
		DefaultAuthOrgID:           settings.DefaultAuthOrgID,
		DefaultAuthOrgSlug:         settings.DefaultAuthOrgSlug,
		DefaultAuthOrgAuthEnforced: settings.DefaultAuthOrgAuthEnforced,
		DefaultAuthOrgAuthMethod:   settings.DefaultAuthOrgAuthMethod,
		EnabledLoginMethods:        settings.EnabledLoginMethods,
		AuthConsentContent:         settings.AuthConsentContent,
		PageFrameContent:           settings.PageFrameContent,
		AllowedStorageHostnames:    settings.AllowedStorageHostnames,
		PasswordPolicy:             validate.UserPasswordPolicy,
		PKCS12PasswordPolicy:       validate.PKCS12PasswordPolicy,
		IsPublicSecretSharingOff:   env.DisablePublicSecretSharing,
		V4RolloutPercentage:        env.V4RolloutPercentage,
		IsClickhouseAuditLogOn:     instance.ClickhouseAuditLogEnabled,
		IsInstanceSetupTokenNeeded: !isInitialized && instance.HasInstanceSetupToken,
		MaxSecretsPerBatchRequest:  instance.MaxSecretsPerBatchRequest,
	}
	if version := h.deps.UpdateCheck.AvailableUpdateVersion(ctx); version != "" {
		config.LatestAvailableVersion = &version
	}
	if caller != nil {
		fipsEnabled := instance.FipsEnabled()
		config.FipsEnabled, config.IsInfraManagementEnabled = &fipsEnabled, &instance.InfraManagementEnabled
	}
	if !isServerAdmin(caller) {
		return &getConfigRes{Config: config}, nil
	}

	instanceID, hasOfflineLicense := settings.InstanceID.String(), h.deps.License.HasOfflineLicenseKey()
	createdAt := settings.CreatedAt.UTC().Format(jsISOTime)
	adminIdentityIDs := settings.AdminIdentityIDs
	config.InstanceID = &instanceID
	config.CreatedAt = &createdAt
	config.TrustLdapEmails = &settings.TrustLdapEmails
	config.OnboardingCompleted = &settings.OnboardingCompleted
	config.AdminIdentityIDs = &adminIdentityIDs
	config.IsMigrationModeOn = &instance.MaintenanceMode
	config.IsSecretScanningDisabled = &instance.DisableSecretScanning
	config.KubernetesAutoFetchServiceAccountToken = &instance.KubernetesAutoFetchServiceAccountToken
	config.ParamsFolderSecretDetectionEnabled = &instance.ParamsFolderSecretDetectionEnabled
	config.IsOfflineUsageReportsEnabled = &hasOfflineLicense
	return &getConfigRes{Config: config}, nil
}

func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, getConfigRes]{
		Method: http.MethodGet, Path: "/config",
		OperationID: "getAdminConfig", Hidden: true, RateLimit: route.ReadLimit,
		Handler: h.getConfig,
	})
	h.registerConsoleReads(r)
	h.registerMaintenance(r)
}
