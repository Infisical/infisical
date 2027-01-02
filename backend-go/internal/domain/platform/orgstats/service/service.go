// Package service reads an organization's per-product resource counts.
package service

import (
	"context"
	"log/slog"
	"strconv"
	"time"

	"github.com/infisical/api/internal/domain/platform/orgstats/models"
	"github.com/infisical/api/internal/domain/platform/orgstats/store"
	"github.com/infisical/api/internal/platform/auth"
)

// Findings grow with every scan, so theirs is the one count not run on each dashboard load.
const findingsCacheTTL = 5 * time.Minute

type KeyStore interface {
	GetItem(ctx context.Context, key string) (string, error)
	SetItemWithExpiry(ctx context.Context, key string, expiry time.Duration, value string) error
}

type Deps struct {
	Store    store.Store
	KeyStore KeyStore
}

type Service struct {
	logger *slog.Logger
	deps   Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	return &Service{logger: logger, deps: *deps}
}

// ProductStats counts what the actor's organization holds. Any member may read it: the route has
// no permission check beyond the session's organization.
func (s *Service) ProductStats(ctx context.Context, actor *auth.Identity) (*models.Stats, error) {
	orgID := actor.OrgID.String()
	stats, err := s.deps.Store.Stats(ctx, orgID)
	if err != nil {
		return nil, err
	}
	stats.ScanningFindings, err = s.scanningFindings(ctx, orgID)
	if err != nil {
		return nil, err
	}
	return stats, nil
}

// The cache is best effort: a key store failure falls back to counting.
func (s *Service) scanningFindings(ctx context.Context, orgID string) (int, error) {
	key := "org-secret-scanning-findings-count:" + orgID
	cached, err := s.deps.KeyStore.GetItem(ctx, key)
	if err != nil {
		s.logger.WarnContext(ctx, "orgstats: failed to read the findings count cache", slog.String("key", key), slog.Any("error", err))
	} else if count, parseErr := strconv.Atoi(cached); cached != "" && parseErr == nil {
		return count, nil
	}

	count, err := s.deps.Store.ScanningFindings(ctx, orgID)
	if err != nil {
		return 0, err
	}
	if err := s.deps.KeyStore.SetItemWithExpiry(ctx, key, findingsCacheTTL, strconv.Itoa(count)); err != nil {
		s.logger.WarnContext(ctx, "orgstats: failed to write the findings count cache", slog.String("key", key), slog.Any("error", err))
	}
	return count, nil
}
