package handler

import (
	"context"
	"fmt"
	"net/http"
	"slices"
	"strings"

	"github.com/infisical/api/internal/domain/platform/serveradmin/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
)

// CacheAdmin starts and reports the instance-wide cache invalidation.
type CacheAdmin interface {
	Invalidate(ctx context.Context, cacheType service.CacheType) error
	IsInvalidating(ctx context.Context) (bool, error)
}

// CronTrigger runs a registered scheduled job now.
type CronTrigger interface {
	RunNow(ctx context.Context, name string) error
}

// Telemetry records an accepted admin command under the caller.
type Telemetry interface {
	InvalidateCache(ctx context.Context, actor *auth.Identity)
}

type (
	invalidateCacheReq struct {
		Body struct {
			Type *string `json:"type" validate:"required,oneof=all secrets"`
		}
	}
	messageRes struct {
		Message string `json:"message"`
	}
	invalidatingCacheRes struct {
		Invalidating bool `json:"invalidating"`
	}
	triggerCronReq struct {
		JobName string `path:"jobName"`
	}
	triggerCronRes struct {
		JobName string `json:"jobName"`
	}
)

// cronJobNames mirrors CronJobName in backend/src/lib/cron/cron-job.ts, which the TS route validates against.
var cronJobNames = []string{
	"health-alert",
	"iac-lease-expiry",
	"kms-root-key-cleanup",
	"daily-reminders",
	"daily-resource-cleanup",
	"daily-secret-version-cleanup",
	"daily-audit-log-cleanup",
	"daily-resource-notification",
	"frequent-resource-cleanup",
	"certificate-cleanup",
	"certificate-v3-auto-renewal",
	"ca-daily-auto-renewal",
	"daily-expiring-pki-item-alert",
	"daily-pki-alert-v2-processing",
	"pki-sync-cleanup",
	"pki-sync-health-check",
	"pki-subscriber-daily-auto-renewal",
	"pki-discovery-scheduled-scan",
	"pam-discovery-scheduled-scan",
	"daily-secret-sync-retry",
	"secret-rotation-v2-queue-rotations",
	"app-connection-credential-rotation-queue-rotations",
	"telemetry-instance-stats",
	"telemetry-aggregated-events",
	"telemetry-pki-org-usage",
	"telemetry-pam-org-usage",
	"telemetry-gateway-org-usage",
	"digicert-order-polling",
	"project-env-hard-delete",
	"project-hard-delete",
	"digicert-revocation-sync",
	"scep-intune-revocation-sync",
	"godaddy-order-polling",
	"zerossl-order-polling",
	"ca-crl-rotation",
	"signer-daily-auto-renewal",
	"signer-issuance-polling",
	"signer-pending-revocation-sync",
	"audit-log-stream-outbox-stale-claim-sweeper",
	"audit-log-stream-outbox-cleanup",
	"license-usage-flush",
	"org-access-reconcile-sweep",
	"group-exit-cleanup-sweep",
	"pam-credential-rotation-queue-rotations",
	"pam-heartbeat-queue-checks",
	"monthly-native-integration-deprecation-notice",
	"monthly-legacy-pki-deprecation-notice",
	"daily-alert-processing",
	"secret-scanning-stuck-scan-reaper",
	"instance-update-check",
	"secret-read-activity-flush",
	"secret-read-activity-prune",
	"honey-token-openai-poll",
	"certificate-request-partition-maintenance",
	"agent-vault-session-log-sweep",
	"agent-vault-managed-mcp-usage-report",
}

func validateCronJobName(_ context.Context, req *triggerCronReq) error {
	if slices.Contains(cronJobNames, req.JobName) {
		return nil
	}
	return &errutil.ValidationError{Issues: []errutil.Issue{{
		Code:    "invalid_enum_value",
		Message: fmt.Sprintf("Invalid enum value. Expected '%s', received '%s'", strings.Join(cronJobNames, "' | '"), req.JobName),
		Path:    []any{"jobName"},
	}}}
}

func (h *Handler) registerMaintenance(r *route.Router) {
	route.Register(r, route.Route[invalidateCacheReq, messageRes]{
		Method: http.MethodPost, Path: "/invalidate-cache",
		RateLimit: ratelimit.InvalidateCacheLimit,
		Auth:      route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, req *invalidateCacheReq) (*messageRes, error) {
			caller, err := auth.IdentityFromContext(ctx)
			if err != nil {
				return nil, err
			}
			if err := auth.RequireSuperAdmin(caller); err != nil {
				return nil, err
			}
			if err := h.deps.Cache.Invalidate(ctx, service.CacheType(*req.Body.Type)); err != nil {
				return nil, err
			}
			h.deps.Telemetry.InvalidateCache(ctx, caller)
			return &messageRes{Message: "Cache invalidation job started"}, nil
		},
	})

	route.Register(r, route.Route[route.Empty, invalidatingCacheRes]{
		Method: http.MethodGet, Path: "/invalidating-cache-status",
		RateLimit: route.ReadLimit,
		Auth:      route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Handler: func(ctx context.Context, _ *route.Empty) (*invalidatingCacheRes, error) {
			if err := requireServerAdmin(ctx); err != nil {
				return nil, err
			}
			invalidating, err := h.deps.Cache.IsInvalidating(ctx)
			if err != nil {
				return nil, err
			}
			return &invalidatingCacheRes{Invalidating: invalidating}, nil
		},
	})

	route.Register(r, route.Route[triggerCronReq, triggerCronRes]{
		Method: http.MethodPost, Path: "/cron-jobs/{jobName}/trigger",
		OperationID: "triggerAdminCronJob", Hidden: true, RateLimit: route.WriteLimit,
		Auth:     route.Auth(auth.AuthModeJWT, auth.AuthModeIdentityAccessToken),
		Validate: validateCronJobName,
		Handler: func(ctx context.Context, req *triggerCronReq) (*triggerCronRes, error) {
			if err := requireServerAdmin(ctx); err != nil {
				return nil, err
			}
			if !h.deps.Instance.AllowCronJobTrigger {
				return nil, errutil.Forbidden("Triggering scheduled jobs is turned off on this instance. Set ALLOW_CRON_JOB_TRIGGER=true to allow it.")
			}
			if err := h.deps.Cron.RunNow(ctx, req.JobName); err != nil {
				return nil, err
			}
			return &triggerCronRes{JobName: req.JobName}, nil
		},
	})
}
