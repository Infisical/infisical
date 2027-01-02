package server

import (
	"context"
	"log/slog"
	"net/http"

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
			return ratelimit.PlanLimits{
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
