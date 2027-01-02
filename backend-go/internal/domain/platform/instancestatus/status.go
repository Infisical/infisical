// Package instancestatus serves GET /api/status: the public liveness and
// readiness probe, which also tells the login page which instance features are
// configured. It is a single read with no rules of its own, so it has a handler
// and no models, store or service.
package instancestatus

import (
	"context"
	"net/http"
	"time"

	"github.com/infisical/api/internal/platform/httpx/route"
)

// Settings are the instance settings an administrator can change at runtime.
type Settings struct {
	AllowSignUp             bool
	AuditLogStorageDisabled bool
}

// SettingsReader reads the current instance settings.
type SettingsReader interface {
	InstanceStatusSettings(ctx context.Context) (Settings, error)
}

// Features are the boot-time facts reported by the route.
type Features struct {
	EmailConfigured          bool
	RedisConfigured          bool
	SecretScanningConfigured bool
	SAMLDefaultOrgSlug       string
	// MaxIdentityAccessTokenTTL is MAX_MACHINE_IDENTITY_TOKEN_AGE in seconds.
	MaxIdentityAccessTokenTTL int64
}

type Handler struct {
	features Features
	settings SettingsReader
	now      func() time.Time
}

func NewHandler(features Features, settings SettingsReader) *Handler {
	return &Handler{features: features, settings: settings, now: time.Now}
}

type statusRes struct {
	Date                      string `json:"date"`
	Message                   string `json:"message"`
	EmailConfigured           bool   `json:"emailConfigured"`
	InviteOnlySignup          bool   `json:"inviteOnlySignup"`
	RedisConfigured           bool   `json:"redisConfigured"`
	SecretScanningConfigured  bool   `json:"secretScanningConfigured"`
	SAMLDefaultOrgSlug        string `json:"samlDefaultOrgSlug,omitempty"`
	AuditLogStorageDisabled   bool   `json:"auditLogStorageDisabled"`
	MaxIdentityAccessTokenTTL int64  `json:"maxIdentityAccessTokenTTL"`
}

// jsDateLayout is Date.prototype.toISOString: UTC with exactly three fraction digits.
const jsDateLayout = "2006-01-02T15:04:05.000Z"

// Register mounts the route; r is the root router.
func (h *Handler) Register(r *route.Router) {
	route.Register(r, route.Route[route.Empty, statusRes]{
		Method:      http.MethodGet,
		Path:        "/api/status",
		OperationID: "getInstanceStatus",
		Tags:        []string{"Instance"},
		Description: "Get the status of the Infisical instance and the features configured on it. Public and unauthenticated; used by liveness and readiness probes and exempt from the API-wide rate limit.",
		RateLimit:   route.ReadLimit,
		Handler: func(ctx context.Context, _ *route.Empty) (*statusRes, error) {
			settings, err := h.settings.InstanceStatusSettings(ctx)
			if err != nil {
				return nil, err
			}
			return &statusRes{
				Date:            h.now().UTC().Format(jsDateLayout),
				Message:         "Ok",
				EmailConfigured: h.features.EmailConfigured,
				// The TS route reports allowSignUp under this name; clients read it that way.
				InviteOnlySignup:          settings.AllowSignUp,
				RedisConfigured:           h.features.RedisConfigured,
				SecretScanningConfigured:  h.features.SecretScanningConfigured,
				SAMLDefaultOrgSlug:        h.features.SAMLDefaultOrgSlug,
				AuditLogStorageDisabled:   settings.AuditLogStorageDisabled,
				MaxIdentityAccessTokenTTL: h.features.MaxIdentityAccessTokenTTL,
			}, nil
		},
	})
}
