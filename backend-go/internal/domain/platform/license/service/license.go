package service

import (
	"context"
	"fmt"
	"log/slog"
	"sync/atomic"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	"github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/errutil"
)

// Deps is everything the License domain needs. Instance is the instance's license as resolved at
// boot, so nothing runs without one.
type Deps struct {
	Instance    *models.InstanceEntitlements
	Policy      Policy
	Plans       PlanCache
	Orgs        OrgDirectory
	OrgCloser   OrgCloser
	UsageSink   UsageSink
	UsageReport UsageReportCache
	Jobs        JobQueue
}

// Service answers what an org, or the instance, is entitled to.
type Service struct {
	logger   *slog.Logger
	policy   Policy
	plans    PlanCache
	orgs     OrgDirectory
	closer   OrgCloser
	queue    *usageQueue
	bg       *background
	instance atomic.Pointer[models.InstanceEntitlements]
}

// New builds the three services of the domain over one usage queue.
func New(_ context.Context, logger *slog.Logger, deps *Deps) (*Service, *Metering, *Reporter) {
	bg := &background{}
	counters := NewCounters(deps.Orgs)
	queue := &usageQueue{
		logger: logger, jobs: deps.Jobs, server: deps.UsageSink, reports: deps.UsageReport, counters: counters, bg: bg,
	}
	license := &Service{
		logger: logger, policy: deps.Policy, plans: deps.Plans, orgs: deps.Orgs, closer: deps.OrgCloser, queue: queue, bg: bg,
	}
	license.instance.Store(deps.Instance)
	metering := &Metering{logger: logger, counters: counters, queue: queue, license: license, orgs: deps.Orgs}
	reporter := &Reporter{
		logger: logger, counters: counters, reports: deps.UsageReport, queue: queue, license: license,
		server: deps.UsageSink, orgs: deps.Orgs,
	}
	return license, metering, reporter
}

// Wait blocks until background refreshes and reconciles have finished. Call it on shutdown.
func (s *Service) Wait() { s.bg.Wait() }

// InstanceEntitlements is the instance's own license. It is held per process and replaced only by
// RefreshInstanceEntitlements.
func (s *Service) InstanceEntitlements() *models.InstanceEntitlements { return s.instance.Load() }

// HasOfflineLicenseKey reports an offline key in the environment, whether or not it verifies.
func (s *Service) HasOfflineLicenseKey() bool { return s.policy.IsOffline() }

// GetPlan never fails. A self-hosted org gets the instance license. On cloud a cached plan is
// served until it expires and refreshed in the background once stale; the free plan is served,
// uncached, only when nothing is cached and nothing can be fetched.
func (s *Service) GetPlan(ctx context.Context, orgID string) *models.Plan {
	instance := s.InstanceEntitlements()
	if !instance.IsCloud() {
		return instance.Plan()
	}
	plan, err := s.cloudPlan(ctx, orgID)
	if err != nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("getPlan: failed to read the plan, serving the free plan uncached [orgId=%s]", orgID), "error", err)
		return s.policy.FreePlan()
	}
	return plan
}

// GetResourceLimits is uncapped on self-hosted. A cache miss reaches the License Server, so call
// it before opening a transaction.
func (s *Service) GetResourceLimits(ctx context.Context, orgID string) models.ResourceLimits {
	if !s.InstanceEntitlements().IsCloud() {
		return models.NoResourceLimits()
	}
	return models.ResourceLimitsFromPlan(s.GetPlan(ctx, orgID))
}

// cloudPlan reads the cache under the given org first, so a root org's cached plan is served
// without the database.
func (s *Service) cloudPlan(ctx context.Context, orgID string) (*models.Plan, error) {
	rootOrgID := orgID
	cached, err := s.plans.Read(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if cached.Plan == nil {
		rootOrgID, err = s.orgs.FindRootOrgID(ctx, orgID)
		if err != nil {
			return nil, err
		}
		if rootOrgID == "" {
			return s.policy.FreePlan(), nil
		}
		if rootOrgID != orgID {
			if cached, err = s.plans.Read(ctx, rootOrgID); err != nil {
				return nil, err
			}
		}
	}

	plan := cached.Plan
	if plan == nil {
		if plan, err = s.fetchPlanOrFree(ctx, rootOrgID); err != nil {
			return nil, err
		}
	}
	if cached.NeedsRefresh() {
		s.revalidateInBackground(rootOrgID)
	}
	if plan.IsPaid() {
		s.queue.reconcile(orgID)
	}
	return plan, nil
}

// fetchPlanOrFree caches nothing when the License Server fails, so the next read fetches again.
func (s *Service) fetchPlanOrFree(ctx context.Context, rootOrgID string) (*models.Plan, error) {
	fetched, err := s.policy.FetchPlan(ctx, licenseserver.EntitlementOrg{ID: rootOrgID})
	if err != nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("getPlan: the License Server failed, serving the free plan uncached [orgId=%s]", rootOrgID), "error", err)
		return s.policy.FreePlan(), nil
	}
	if err := s.plans.Write(ctx, rootOrgID, fetched); err != nil {
		return nil, err
	}
	return fetched, nil
}

// revalidateInBackground lets one caller at a time refresh a root org's plan while reads keep
// getting the cached one. A failed refresh leaves the cached plan in place. The lock is not
// released, so a billing change polls the License Server at most once per lock expiry.
func (s *Service) revalidateInBackground(rootOrgID string) {
	s.bg.run(func(ctx context.Context) {
		acquired, err := s.plans.AcquireRevalidateLock(ctx, rootOrgID)
		if err == nil && acquired {
			var fetched *models.Plan
			if fetched, err = s.policy.FetchPlan(ctx, licenseserver.EntitlementOrg{ID: rootOrgID}); err == nil {
				err = s.plans.Write(ctx, rootOrgID, fetched)
			}
		}
		if err != nil {
			s.logger.ErrorContext(ctx, fmt.Sprintf("getPlan: background revalidation failed [orgId=%s]", rootOrgID), "error", err)
		}
	})
}

// RefreshPlan replaces the cached plan with a fresh one. On cloud the fetch comes first, so a
// License Server failure keeps the current plan and is returned. On self-hosted it refreshes the
// instance license.
func (s *Service) RefreshPlan(ctx context.Context, orgID string) error {
	if !s.InstanceEntitlements().IsCloud() {
		return s.RefreshInstanceEntitlements(ctx)
	}
	rootOrgID, err := s.orgs.FindRootOrgID(ctx, orgID)
	if err != nil {
		return err
	}
	if rootOrgID == "" {
		return nil
	}
	fetched, err := s.policy.FetchPlan(ctx, licenseserver.EntitlementOrg{ID: rootOrgID})
	if err != nil {
		return errutil.InternalServer("Failed to refresh the plan because the license server could not be reached. Your current plan stays in place; try again in a few minutes.").
			WithName("RefreshPlan").WithErrf("license.RefreshPlan(orgID=%s): %w", orgID, err)
	}
	if err := s.plans.Write(ctx, rootOrgID, fetched); err != nil {
		return errutil.InternalServer("Failed to refresh the plan").WithErrf("license.RefreshPlan(orgID=%s): %w", orgID, err)
	}
	return nil
}

// RefreshPlanAfterBillingChange keeps serving the cached plan and marks it for a background
// refresh: the License Server may not have applied the change yet. checkout allows for a hosted
// checkout the customer still has to finish. It never fails the caller, whose change is already in.
func (s *Service) RefreshPlanAfterBillingChange(ctx context.Context, orgID string, checkout bool) {
	if !s.InstanceEntitlements().IsCloud() {
		return
	}
	rootOrgID, err := resolveRootOrgID(ctx, s.orgs, orgID)
	if err == nil {
		err = s.plans.MarkForRevalidation(ctx, rootOrgID, checkout)
	}
	if err != nil {
		s.logger.ErrorContext(ctx, fmt.Sprintf("refreshPlan: failed to mark the plan for revalidation [orgId=%s]", orgID), "error", err)
	}
}

// RefreshInstanceEntitlements re-reads a self-hosted online license. On failure the current
// license stays.
func (s *Service) RefreshInstanceEntitlements(ctx context.Context) error {
	refreshed, err := s.policy.RefreshInstanceEntitlements(ctx, false)
	if err != nil {
		return err
	}
	if refreshed != nil {
		s.instance.Store(refreshed)
	}
	return nil
}

// BindInstanceLicense exchanges the license key again once the instance's first org exists, so a
// license locked to one instance binds now rather than when the cached token expires.
func (s *Service) BindInstanceLicense(ctx context.Context) {
	refreshed, err := s.policy.RefreshInstanceEntitlements(ctx, true)
	if err != nil {
		s.logger.ErrorContext(ctx, "bindInstanceLicense: failed to refresh the instance license with its org", "error", err)
		return
	}
	if refreshed != nil {
		s.instance.Store(refreshed)
	}
}

// CloseDeletedOrg is for root orgs on cloud. It is safe to repeat and returns the failure so the
// caller can retry.
func (s *Service) CloseDeletedOrg(ctx context.Context, orgID string) (*licenseserver.OrgDeletedResult, error) {
	result, err := s.closer.DeleteOrganization(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if err := s.plans.Delete(ctx, orgID); err != nil {
		return nil, err
	}
	return result, nil
}

// GetSeatUsage counts the root org's tree on cloud and the whole instance on self-hosted. To
// enforce a limit when adding a member, read it before the transaction and check it with
// SeatUsage.AssertAvailable inside.
func (s *Service) GetSeatUsage(ctx context.Context, orgID string) (models.SeatUsage, error) {
	if !s.InstanceEntitlements().IsCloud() {
		return countSeats(ctx, s.orgs, models.WholeInstance())
	}
	rootOrgID, err := s.orgs.FindRootOrgID(ctx, orgID)
	if err != nil {
		return models.SeatUsage{}, err
	}
	if rootOrgID == "" {
		return models.SeatUsage{}, errutil.NotFound("Organization with ID '%s' not found", orgID)
	}
	return countSeats(ctx, s.orgs, models.OrgUsage(rootOrgID))
}

// InstanceSeatUsage counts every org in the database.
func (s *Service) InstanceSeatUsage(ctx context.Context) (models.SeatUsage, error) {
	return countSeats(ctx, s.orgs, models.WholeInstance())
}

// SeatCountScope is what to count seats over for a check that must be atomic with its insert:
// pass it to the organizations domain's locked count inside the transaction.
func (s *Service) SeatCountScope(orgID string) models.UsageScope {
	if s.InstanceEntitlements().IsCloud() {
		return models.OrgUsage(orgID)
	}
	return models.WholeInstance()
}

// resolveRootOrgID falls back to the org itself when it does not exist.
func resolveRootOrgID(ctx context.Context, orgs OrgDirectory, orgID string) (string, error) {
	rootOrgID, err := orgs.FindRootOrgID(ctx, orgID)
	if err != nil {
		return "", err
	}
	if rootOrgID == "" {
		return orgID, nil
	}
	return rootOrgID, nil
}
