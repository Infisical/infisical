package server

import (
	"context"
	"fmt"
	"log/slog"
	"net/http"

	"github.com/google/uuid"
	"go.opentelemetry.io/otel"

	"github.com/infisical/api/internal/platform/auth"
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

func newSecretReadLimits(logger *slog.Logger, infra *api.Infra) (*SecretReadLimits, error) {
	cfg := infra.Config
	concurrencyMode, err := secretread.ParseMode(string(cfg.SecretReadConcurrencyLimitMode))
	if err != nil {
		return nil, err
	}
	budgetMode, err := secretread.ParseMode(string(cfg.SecretReadOrgBudgetMode))
	if err != nil {
		return nil, err
	}

	limiter := newRateLimiter(logger, infra)
	// The global MeterProvider delegates to the SDK one the otel domain installs in its Build.
	var metrics secretread.Metrics = secretread.NoMetrics{}
	if infra.Config.OTELTelemetryCollectionEnabled {
		if metrics, err = secretread.NewOTelMetrics(otel.GetMeterProvider()); err != nil {
			return nil, fmt.Errorf("create secret read instruments: %w", err)
		}
	}
	concurrency, err := secretread.NewConcurrency(logger, metrics, &secretread.ConcurrencyConfig{
		Mode:                concurrencyMode,
		MemoryLimit:         secretread.DetectMemoryLimit(),
		HeapBaselineBytes:   int64(cfg.SecretReadHeapBaselineBytes),
		HeapReserveBytes:    int64(cfg.SecretReadHeapReserveBytes),
		PeakBytesPerSecret:  int64(cfg.SecretReadPeakBytesPerSecret),
		DefaultSecretWeight: cfg.SecretReadDefaultSecretWeight,
		MultiTenant:         limiter.Enabled(),
	})
	if err != nil {
		return nil, err
	}
	budget := secretread.NewOrgBudget(logger, metrics, secretread.NewRedisBudgetStore(infra.Redis), secretread.OrgBudgetConfig{
		Mode:             budgetMode,
		Credits:          int64(cfg.SecretReadOrgBudget),
		SecretsPerCredit: cfg.SecretReadOrgBudgetSecretsPerCredit,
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
