package secretread

import (
	"context"
	"errors"
	"time"

	"github.com/redis/go-redis/v9"

	"github.com/infisical/api/internal/platform/httpx/ratelimit"
)

type redisBudgetStore struct {
	primary redis.UniversalClient
	counter ratelimit.Counter
}

// NewRedisBudgetStore keeps budgets in Redis. primary must be the primary, not a replica.
func NewRedisBudgetStore(primary redis.UniversalClient) BudgetStore {
	return &redisBudgetStore{primary: primary, counter: ratelimit.NewRedisCounter(primary)}
}

func (s *redisBudgetStore) Spent(ctx context.Context, key string) (int64, time.Duration, error) {
	credits, err := s.primary.Get(ctx, key).Int64()
	if errors.Is(err, redis.Nil) {
		return 0, 0, nil
	}
	if err != nil {
		return 0, 0, err
	}
	// A TTL failure only costs the caller an exact Retry-After.
	ttl, err := s.primary.PTTL(ctx, key).Result()
	if err != nil {
		ttl = 0
	}
	return credits, max(0, ttl), nil
}

func (s *redisBudgetStore) Increment(ctx context.Context, key string, by int64, window time.Duration) (int64, time.Duration, error) {
	return s.counter.Increment(ctx, key, by, window)
}
