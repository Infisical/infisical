package server

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"strconv"

	"github.com/google/uuid"
	"go.opentelemetry.io/otel"

	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/config"
	"github.com/infisical/api/internal/platform/httpx/secretread"

	"github.com/infisical/api/internal/platform/httpx"
	"github.com/infisical/api/internal/platform/httpx/ratelimit"
	"github.com/infisical/api/internal/platform/httpx/route"
	"github.com/infisical/api/internal/server/api"
)

// newRateLimiter builds the limiter behind every typed route. As in the TS
// server, requests are only limited on Infisical Cloud in production.
func newRateLimiter(logger *slog.Logger, infra *api.Infra) *ratelimit.Limiter {
	return ratelimit.New(ratelimit.Deps{
		Enabled: infra.Config.IsProductionMode && infra.Config.IsCloud,
		Counter: ratelimit.NewRedisCounter(infra.Redis),
		PlanLimits: func(ctx context.Context, orgID string) (ratelimit.PlanLimits, error) {
			plan, err := infra.License.GetPlan(ctx, orgID)
			if err != nil {
				return ratelimit.PlanLimits{}, err
			}
			slug := ""
			if plan.Slug != nil {
				slug = *plan.Slug
			}
			return ratelimit.PlanLimits{
				Slug:    slug,
				Read:    positiveOrNil(plan.RateLimits.ReadLimit),
				Write:   positiveOrNil(plan.RateLimits.WriteLimit),
				Secrets: positiveOrNil(plan.RateLimits.SecretsLimit),
			}, nil
		},
		WriteError: httpx.NewErrorWriter(logger).Write,
	})
}

// The license feature set decodes a limit the plan does not set as 0.
func positiveOrNil(limit int) *int {
	if limit <= 0 {
		return nil
	}
	return &limit
}

func rateLimitHook(limiter *ratelimit.Limiter) func(route.RateLimit) func(http.Handler) http.Handler {
	return func(bucket route.RateLimit) func(http.Handler) http.Handler {
		if bucket == route.NoLimit {
			return limiter.Global
		}
		return limiter.Middleware(bucket)
	}
}

// SecretReadLimits is what routes that list secret values resolve under
// SecretReadLimitsName to apply the two secret read limits.
type SecretReadLimits struct {
	Concurrency *secretread.Concurrency
	OrgBudget   *secretread.OrgBudget
	limiter     *ratelimit.Limiter
}

const SecretReadLimitsName = "platform/httpx/secretread"

// Caller is who the request's reads are counted against.
func (l *SecretReadLimits) Caller(ctx context.Context) secretread.Caller {
	identity, err := auth.IdentityFromContext(ctx)
	if err != nil || identity.RootOrgID == uuid.Nil {
		return secretread.Caller{}
	}
	return secretread.Caller{RootOrgID: identity.RootOrgID.String(), PlanSlug: l.limiter.PlanSlug(ctx)}
}

// TODO(port): config. The SECRET_READ_* settings are read from the environment
// here, with the defaults of backend/src/lib/config/env.ts, until config.Config carries them.
func envInt(name string, fallback, minimum int64) (int64, error) {
	raw := os.Getenv(name)
	if raw == "" {
		return fallback, nil
	}
	value, err := strconv.ParseInt(raw, 10, 64)
	if err != nil || value < minimum {
		return 0, fmt.Errorf("%s must be an integer of at least %d, got %q", name, minimum, raw)
	}
	return value, nil
}

func newSecretReadLimits(logger *slog.Logger, infra *api.Infra) (*SecretReadLimits, error) {
	concurrencyMode, err := secretread.ParseMode(os.Getenv("SECRET_READ_CONCURRENCY_LIMIT_MODE"))
	if err != nil {
		return nil, err
	}
	budgetMode, err := secretread.ParseMode(os.Getenv("SECRET_READ_ORG_BUDGET_MODE"))
	if err != nil {
		return nil, err
	}
	settings := map[string]int64{}
	for _, setting := range []struct {
		name              string
		fallback, minimum int64
	}{
		{"SECRET_READ_HEAP_BASELINE_BYTES", 536_870_912, 0},
		{"SECRET_READ_HEAP_RESERVE_BYTES", 536_870_912, 0},
		{"SECRET_READ_PEAK_BYTES_PER_SECRET", 16_384, 1},
		{"SECRET_READ_DEFAULT_SECRET_WEIGHT", 100, 1},
		{"SECRET_READ_ORG_BUDGET", 1000, 1},
		{"SECRET_READ_ORG_BUDGET_SECRETS_PER_CREDIT", 100, 1},
	} {
		if settings[setting.name], err = envInt(setting.name, setting.fallback, setting.minimum); err != nil {
			return nil, err
		}
	}

	limiter := newRateLimiter(logger, infra)
	// TODO(port): license-telemetry. The global MeterProvider exports nothing
	// until the telemetry unit installs the SDK one.
	var metrics secretread.Metrics = secretread.NoMetrics{}
	if infra.Config.OTELTelemetryCollectionEnabled {
		if metrics, err = secretread.NewOTelMetrics(otel.GetMeterProvider()); err != nil {
			return nil, fmt.Errorf("create secret read instruments: %w", err)
		}
	}
	concurrency, err := secretread.NewConcurrency(logger, metrics, &secretread.ConcurrencyConfig{
		Mode:                concurrencyMode,
		MemoryLimit:         secretread.DetectMemoryLimit(),
		HeapBaselineBytes:   settings["SECRET_READ_HEAP_BASELINE_BYTES"],
		HeapReserveBytes:    settings["SECRET_READ_HEAP_RESERVE_BYTES"],
		PeakBytesPerSecret:  settings["SECRET_READ_PEAK_BYTES_PER_SECRET"],
		DefaultSecretWeight: int(settings["SECRET_READ_DEFAULT_SECRET_WEIGHT"]),
		MultiTenant:         limiter.Enabled(),
	})
	if err != nil {
		return nil, err
	}
	budget := secretread.NewOrgBudget(logger, metrics, secretread.NewRedisBudgetStore(infra.Redis), secretread.OrgBudgetConfig{
		Mode:             budgetMode,
		Credits:          settings["SECRET_READ_ORG_BUDGET"],
		SecretsPerCredit: int(settings["SECRET_READ_ORG_BUDGET_SECRETS_PER_CREDIT"]),
		MultiTenant:      limiter.Enabled(),
	})
	if infra.Config.OTELTelemetryCollectionEnabled {
		if err := secretread.RegisterGauges(otel.GetMeterProvider(), concurrency); err != nil {
			return nil, fmt.Errorf("register secret read gauges: %w", err)
		}
	}
	return &SecretReadLimits{Concurrency: concurrency, OrgBudget: budget, limiter: limiter}, nil
}

func init() {
	RegisterDomain(Domain{
		Name: SecretReadLimitsName,
		Build: func(_ context.Context, w *Wiring) error {
			limits, err := newSecretReadLimits(w.Logger, w.Infra)
			if err != nil {
				return err
			}
			Provide(w, SecretReadLimitsName, limits)
			return nil
		},
	})
}

// TODO(port): config. OPENAPI_FULL_SPEC is not in config.Config yet.
func isOpenAPIFullSpec(env config.NodeEnv) bool {
	return env != config.NodeEnvProduction && os.Getenv("OPENAPI_FULL_SPEC") == "true"
}
