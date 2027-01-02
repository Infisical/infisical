package service

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type PoolDeps struct {
	Pools      store.Pools
	Gateways   store.Gateways
	Usage      PoolUsage
	Permission Permission
	License    License
	Reviewers  KubernetesReviewers
}

// PoolService manages gateway pools and their memberships.
type PoolService struct {
	logger *slog.Logger
	deps   *PoolDeps
}

func NewPoolService(_ context.Context, logger *slog.Logger, deps *PoolDeps) *PoolService {
	return &PoolService{logger: logger.With(slog.String("service", "gateway-pool")), deps: deps}
}

type PoolListItem struct {
	store.PoolDetails
	ConnectedResourcesCount int
}

type PoolWithMembers struct {
	Pool     *models.Pool
	Gateways []store.PoolMember
}

type PoolMembershipChange struct {
	Membership  *models.PoolMembership
	PoolName    string
	GatewayName string
}

func poolNotFound(poolID string) error {
	return errutil.NotFound("Gateway pool with ID %s not found", poolID)
}

func (s *PoolService) Create(ctx context.Context, actor *auth.Identity, name string) (*models.Pool, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionCreateGatewayPools, SubjectGatewayPool); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	if err := s.assertPoolsOnPlan(ctx, orgID); err != nil {
		return nil, err
	}
	limits := s.deps.License.ResourceLimits(ctx, orgID)
	if limits.Max(licensemodels.ResourceGatewayPoolsPerOrg) != nil {
		used, err := s.deps.Pools.CountInOrgTree(ctx, orgID)
		if err != nil {
			return nil, err
		}
		if err := limits.AssertWithin(licensemodels.ResourceGatewayPoolsPerOrg, used, 1, func(limitMax int) string {
			return fmt.Sprintf("Your organization and its sub-organizations already have the maximum of %d gateway pools. Delete gateway pools you no longer use before creating another.", limitMax)
		}); err != nil {
			return nil, err
		}
	}
	pool, err := models.NewPool(orgID, name, time.Now())
	if err != nil {
		return nil, err
	}
	return s.deps.Pools.Insert(ctx, pool)
}

func (s *PoolService) List(ctx context.Context, actor *auth.Identity) ([]PoolListItem, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionListGatewayPools, SubjectGatewayPool); err != nil {
		return nil, err
	}
	pools, err := s.deps.Pools.ListByOrgWithDetails(ctx, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	if len(pools) == 0 {
		return []PoolListItem{}, nil
	}
	ids := make([]string, len(pools))
	for i, pool := range pools {
		ids[i] = pool.Pool.ID()
	}
	counts, err := s.deps.Usage.CountForPools(ctx, ids)
	if err != nil {
		return nil, err
	}
	items := make([]PoolListItem, len(pools))
	for i, pool := range pools {
		items[i] = PoolListItem{PoolDetails: pool, ConnectedResourcesCount: counts[pool.Pool.ID()]}
	}
	return items, nil
}

func (s *PoolService) Get(ctx context.Context, actor *auth.Identity, poolID string) (*PoolWithMembers, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionListGatewayPools, SubjectGatewayPool); err != nil {
		return nil, err
	}
	pool, err := s.findPool(ctx, poolID, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	members, err := s.deps.Pools.ListMembers(ctx, poolID)
	if err != nil {
		return nil, err
	}
	return &PoolWithMembers{Pool: pool, Gateways: members}, nil
}

// Rename returns the pool unchanged when name is nil.
func (s *PoolService) Rename(ctx context.Context, actor *auth.Identity, poolID string, name *string) (*models.Pool, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionEditGatewayPools, SubjectGatewayPool); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	if err := s.assertPoolsOnPlan(ctx, orgID); err != nil {
		return nil, err
	}
	pool, err := s.findPool(ctx, poolID, orgID)
	if err != nil {
		return nil, err
	}
	if name == nil {
		return pool, nil
	}
	renamed, err := s.deps.Pools.Rename(ctx, poolID, *name)
	if err != nil {
		return nil, err
	}
	if renamed == nil {
		return nil, poolNotFound(poolID)
	}
	return renamed, nil
}

// Delete returns the pool as it was before the delete.
func (s *PoolService) Delete(ctx context.Context, actor *auth.Identity, poolID string) (*models.Pool, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionDeleteGatewayPools, SubjectGatewayPool); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	pool, err := s.findPool(ctx, poolID, orgID)
	if err != nil {
		return nil, err
	}

	// The foreign key from Resource Auth's Kubernetes configs would refuse too, but only with the
	// generic consumer message, which cannot name the resources an admin has to repoint.
	reviewers, err := s.deps.Reviewers.ListThroughPool(ctx, poolID)
	if err != nil {
		return nil, err
	}
	if len(reviewers) > 0 {
		names, err := describeReviewers(ctx, s.deps.Gateways, orgID, reviewers)
		if err != nil {
			return nil, err
		}
		return nil, errutil.BadRequest("Gateway pool '%s' reviews Kubernetes tokens for %s. Point them at a different reviewer before deleting this pool.",
			pool.Name(), strings.Join(names, ", "))
	}

	// The projects' foreign key is ON DELETE SET NULL, which would leave them with nowhere to run.
	iacProjects, err := s.deps.Usage.ListIacProjectsForPool(ctx, poolID)
	if err != nil {
		return nil, err
	}
	if len(iacProjects) > 0 {
		names := make([]string, len(iacProjects))
		for i, project := range iacProjects {
			names[i] = "'" + project.Name + "'"
		}
		return nil, errutil.BadRequest("Gateway pool '%s' runs infrastructure for project(s) %s. Choose a different gateway or pool in those projects' Infrastructure Management settings before deleting this pool.",
			pool.Name(), strings.Join(names, ", "))
	}

	if err := s.deps.Pools.Delete(ctx, pool); err != nil {
		return nil, err
	}
	return pool, nil
}

func (s *PoolService) AddGateway(ctx context.Context, actor *auth.Identity, poolID, gatewayID string) (*PoolMembershipChange, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionEditGatewayPools, SubjectGatewayPool); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	if err := s.assertPoolsOnPlan(ctx, orgID); err != nil {
		return nil, err
	}
	pool, gateway, err := s.findPoolAndGateway(ctx, poolID, gatewayID, orgID)
	if err != nil {
		return nil, err
	}
	membership, err := s.deps.Pools.AddMember(ctx, poolID, gatewayID)
	if err != nil {
		return nil, err
	}
	return &PoolMembershipChange{Membership: membership, PoolName: pool.Name(), GatewayName: gateway.Name()}, nil
}

func (s *PoolService) RemoveGateway(ctx context.Context, actor *auth.Identity, poolID, gatewayID string) (*PoolMembershipChange, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionEditGatewayPools, SubjectGatewayPool); err != nil {
		return nil, err
	}
	pool, gateway, err := s.findPoolAndGateway(ctx, poolID, gatewayID, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	membership, err := s.deps.Pools.RemoveMember(ctx, poolID, gatewayID)
	if err != nil {
		return nil, err
	}
	if membership == nil {
		return nil, errutil.NotFound("Gateway is not a member of this pool.")
	}
	return &PoolMembershipChange{Membership: membership, PoolName: pool.Name(), GatewayName: gateway.Name()}, nil
}

func (s *PoolService) ConnectedResources(ctx context.Context, actor *auth.Identity, poolID string) (*models.PoolConnectedResources, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionListGatewayPools, SubjectGatewayPool); err != nil {
		return nil, err
	}
	if _, err := s.findPool(ctx, poolID, actor.OrgID.String()); err != nil {
		return nil, err
	}
	return s.deps.Usage.ListForPool(ctx, poolID)
}

func (s *PoolService) assertPoolsOnPlan(ctx context.Context, orgID string) error {
	return assertPoolsOnPlan(ctx, s.deps.License, orgID)
}

func assertPoolsOnPlan(ctx context.Context, license License, orgID string) error {
	if !license.HasFeature(ctx, orgID, licensemodels.FeatureGatewayPool) {
		return errutil.BadRequest("Your current plan does not support gateway pools. Please upgrade to an Enterprise plan.")
	}
	return nil
}

func (s *PoolService) findPool(ctx context.Context, poolID, orgID string) (*models.Pool, error) {
	pool, err := s.deps.Pools.FindInOrg(ctx, poolID, orgID)
	if err != nil {
		return nil, err
	}
	if pool == nil {
		return nil, poolNotFound(poolID)
	}
	return pool, nil
}

func (s *PoolService) findPoolAndGateway(ctx context.Context, poolID, gatewayID, orgID string) (*models.Pool, *models.Gateway, error) {
	pool, err := s.findPool(ctx, poolID, orgID)
	if err != nil {
		return nil, nil, err
	}
	gateway, err := s.deps.Gateways.FindInOrg(ctx, gatewayID, orgID)
	if err != nil {
		return nil, nil, err
	}
	if gateway == nil {
		return nil, nil, errutil.NotFound("Gateway with ID %s not found", gatewayID)
	}
	return pool, gateway, nil
}

// describeReviewers names gateways by name; anything else Resource Auth binds is named by its kind and id.
func describeReviewers(ctx context.Context, gateways store.Gateways, orgID string, reviewers []KubernetesReviewer) ([]string, error) {
	var gatewayIDs []string
	for _, reviewer := range reviewers {
		if reviewer.IsGateway {
			gatewayIDs = append(gatewayIDs, reviewer.ID)
		}
	}
	gatewayNames := map[string]string{}
	if len(gatewayIDs) > 0 {
		found, err := gateways.ListByIDs(ctx, orgID, gatewayIDs, pgtx.Replica)
		if err != nil {
			return nil, err
		}
		for _, gateway := range found {
			gatewayNames[gateway.ID()] = gateway.Name()
		}
	}
	names := make([]string, len(reviewers))
	for i, reviewer := range reviewers {
		switch {
		case !reviewer.IsGateway:
			names[i] = fmt.Sprintf("%s '%s'", reviewer.Label, reviewer.ID)
		case gatewayNames[reviewer.ID] != "":
			names[i] = "'" + gatewayNames[reviewer.ID] + "'"
		default:
			names[i] = "'" + reviewer.ID + "'"
		}
	}
	return names, nil
}
