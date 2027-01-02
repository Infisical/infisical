// Package service answers whether an organization may broker credentials, and its free usage this month.
// Spec: backend/src/domains/agent-vault/agent-vault/ee/services/access/service.ts.
package service

import (
	"context"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/agentvault/access/models"
	"github.com/infisical/api/internal/domain/agentvault/access/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
)

type License interface {
	IsCloud() bool
	GetPlan(ctx context.Context, orgID string) *licensemodels.Plan
}

type Orgs interface {
	RootOrgID(ctx context.Context, orgID string) (string, error)
}

type Deps struct {
	License   License
	Orgs      Orgs
	FreeUsage store.FreeUsageCache
	Now       func() time.Time
}

type Service struct {
	logger *slog.Logger
	deps   *Deps
}

func New(_ context.Context, logger *slog.Logger, deps *Deps) *Service {
	if deps.Now == nil {
		deps.Now = time.Now
	}
	return &Service{logger: logger, deps: deps}
}

// GetAccess reads the count only when the plan says no.
func (s *Service) GetAccess(ctx context.Context, orgID string) *models.Access {
	isCloud := s.deps.License.IsCloud()
	plan := s.deps.License.GetPlan(ctx, orgID)
	if !models.IsLimited(isCloud, plan) {
		return models.Decide(isCloud, plan, nil, s.deps.Now())
	}
	now := s.deps.Now()
	return models.Decide(isCloud, plan, s.readFreeUsage(ctx, orgID, now), now)
}

// AssertCanBroker refuses an organization past its free requests.
func (s *Service) AssertCanBroker(ctx context.Context, orgID string) error {
	return s.GetAccess(ctx, orgID).AssertAllowed()
}

// readFreeUsage is nil when the count can't be read, which allows: a key store outage never blocks brokering.
func (s *Service) readFreeUsage(ctx context.Context, orgID string, now time.Time) *int {
	rootOrgID, err := s.deps.Orgs.RootOrgID(ctx, orgID)
	if err != nil {
		s.logger.ErrorContext(ctx, "Failed to resolve root organization for Agent Vault free usage, allowing", "orgId", orgID, "error", err)
		return nil
	}
	used, err := s.deps.FreeUsage.Read(ctx, rootOrgID, now)
	if err != nil {
		s.logger.ErrorContext(ctx, "Failed to read Agent Vault free usage, allowing", "rootOrgId", rootOrgID, "error", err)
		return nil
	}
	return &used
}
