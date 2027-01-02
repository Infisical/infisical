package service

import (
	"context"
	"log/slog"
	"math/rand/v2"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/domain/platform/gateway/tunnel"
	"github.com/infisical/api/internal/platform/errutil"
)

// DefaultPoolFailoverAttempts is one retry past the first attempt. More multiplies load onto whichever
// members are still up, which is the flood failover is meant to avoid.
const DefaultPoolFailoverAttempts = 2

const noHealthyGatewaysMessage = "Gateway pool has no healthy gateways."

// GatewayLoad is the shared view of how busy each pool member is.
type GatewayLoad interface {
	Suspect(ctx context.Context, gatewayIDs []string) (map[string]bool, error)
	Scores(ctx context.Context, gatewayIDs []string) (map[string]tunnel.Score, error)
	ClaimLeastLoaded(ctx context.Context, candidates []tunnel.Candidate) (string, error)
	Reserve(ctx context.Context, gatewayID string)
}

type RoutingDeps struct {
	Pools store.Pools
	Load  GatewayLoad
}

// RoutingService picks a pool member for consumers that hold a gatewayId or gatewayPoolId. It checks
// no permission: the caller already owns the binding. Spec: ee/services/gateway-routing/service.ts.
type RoutingService struct {
	logger *slog.Logger
	deps   *RoutingDeps
}

func NewRoutingService(_ context.Context, logger *slog.Logger, deps *RoutingDeps) *RoutingService {
	return &RoutingService{logger: logger, deps: deps}
}

// MemberFilter narrows the pool members a consumer can use.
type MemberFilter func(gateway *models.Gateway) bool

type SelectFromPool struct {
	PoolID             string
	Exclude            map[string]bool
	Filter             MemberFilter
	UnavailableMessage string
}

func (in SelectFromPool) unavailable() error {
	if in.UnavailableMessage != "" {
		return errutil.BadRequest("%s", in.UnavailableMessage)
	}
	return errutil.BadRequest(noHealthyGatewaysMessage)
}

// SelectGatewayFromPool picks the least loaded healthy member, or a random one when the pool cannot be
// load balanced.
func (s *RoutingService) SelectGatewayFromPool(ctx context.Context, in SelectFromPool) (*models.Gateway, error) {
	pool, err := s.deps.Pools.FindByID(ctx, in.PoolID)
	if err != nil {
		return nil, err
	}
	if pool == nil {
		return nil, errutil.NotFound("Gateway pool with ID '%s' not found", in.PoolID)
	}
	healthy, err := s.deps.Pools.ListHealthyMembers(ctx, in.PoolID)
	if err != nil {
		return nil, err
	}
	var eligible []*models.Gateway
	for _, gateway := range healthy {
		if in.Exclude[gateway.ID()] || (in.Filter != nil && !in.Filter(gateway)) {
			continue
		}
		eligible = append(eligible, gateway)
	}
	if len(eligible) == 0 {
		return nil, in.unavailable()
	}

	selected, claimed, candidates, err := s.selectByLoad(ctx, eligible)
	if err != nil {
		s.logger.WarnContext(ctx, "Gateway load lookup failed, falling back to random selection", "poolId", in.PoolID, "error", err)
	}
	if selected == nil {
		selected = pickRandom(candidates)
	}
	// Bookkeeping never fails a selection; the atomic path already claimed its member.
	if !claimed {
		s.deps.Load.Reserve(ctx, selected.ID())
	}
	s.logger.InfoContext(ctx, "Pool gateway selection", "poolId", in.PoolID, "selectedGatewayId", selected.ID())
	return selected, nil
}

// selectByLoad returns the claimed member, and the candidates a random fallback picks from: the
// non-suspect members, or all of them when every member is suspect, since refusing to route is a
// guaranteed outage.
func (s *RoutingService) selectByLoad(ctx context.Context, eligible []*models.Gateway) (*models.Gateway, bool, []*models.Gateway, error) {
	suspect, err := s.deps.Load.Suspect(ctx, gatewayIDs(eligible))
	if err != nil {
		return nil, false, eligible, err
	}
	var candidates []*models.Gateway
	for _, gateway := range eligible {
		if !suspect[gateway.ID()] {
			candidates = append(candidates, gateway)
		}
	}
	if len(candidates) == 0 {
		candidates = eligible
	}
	scores, err := s.deps.Load.Scores(ctx, gatewayIDs(candidates))
	if err != nil {
		return nil, false, candidates, err
	}
	if !canLoadBalance(candidates, scores) {
		return pickRandom(candidates), false, candidates, nil
	}
	// One claim, not read-then-reserve, or concurrent selections all read the same minimum.
	shuffled := append([]*models.Gateway(nil), candidates...)
	rand.Shuffle(len(shuffled), func(i, j int) { shuffled[i], shuffled[j] = shuffled[j], shuffled[i] })
	claims := make([]tunnel.Candidate, len(shuffled))
	for i, gateway := range shuffled {
		claims[i] = tunnel.Candidate{ID: gateway.ID(), Base: scores[gateway.ID()].Base}
	}
	claimedID, err := s.deps.Load.ClaimLeastLoaded(ctx, claims)
	if err != nil {
		return nil, false, candidates, err
	}
	for _, gateway := range candidates {
		if gateway.ID() == claimedID {
			return gateway, true, candidates, nil
		}
	}
	return nil, false, candidates, nil
}

// canLoadBalance: a member too old to report its load can only be scored on what the platform opened
// itself, which is always lower, so a pool that is not fully upgraded picks at random.
func canLoadBalance(candidates []*models.Gateway, scores map[string]tunnel.Score) bool {
	if len(candidates) == 0 {
		return false
	}
	for _, gateway := range candidates {
		if !scores[gateway.ID()].Reported {
			return false
		}
	}
	return true
}

func pickRandom(candidates []*models.Gateway) *models.Gateway {
	return candidates[rand.IntN(len(candidates))]
}

func gatewayIDs(gateways []*models.Gateway) []string {
	ids := make([]string, len(gateways))
	for i, gateway := range gateways {
		ids[i] = gateway.ID()
	}
	return ids
}

func (s *RoutingService) PickHealthyGateway(ctx context.Context, poolID string) (*models.Gateway, error) {
	return s.SelectGatewayFromPool(ctx, SelectFromPool{PoolID: poolID})
}

func (s *RoutingService) ListHealthyGateways(ctx context.Context, poolID string) ([]*models.Gateway, error) {
	return s.deps.Pools.ListHealthyMembers(ctx, poolID)
}

type PoolFailover struct {
	PoolID             string
	GatewayID          string
	Filter             MemberFilter
	MaxAttempts        int
	UnavailableMessage string
}

// RunWithPoolFailover runs operation on the bound gateway, or on a pool member, retrying on another
// member only when the tunnel failed before it was established: the one case that cannot have reached
// the target. It returns the gateway that ran the operation.
func (s *RoutingService) RunWithPoolFailover(ctx context.Context, in PoolFailover, operation func(ctx context.Context, gatewayID string) error) (string, error) {
	if in.GatewayID != "" || in.PoolID == "" {
		if in.GatewayID == "" {
			message := in.UnavailableMessage
			if message == "" {
				message = "No gateway or gateway pool is configured."
			}
			return "", errutil.BadRequest("%s", message)
		}
		return in.GatewayID, operation(ctx, in.GatewayID)
	}
	maxAttempts := in.MaxAttempts
	if maxAttempts == 0 {
		maxAttempts = DefaultPoolFailoverAttempts
	}

	tried := map[string]bool{}
	var lastErr error
	// Sequential: each attempt has to know which member just failed.
	for attempt := range maxAttempts {
		selected, err := s.SelectGatewayFromPool(ctx, SelectFromPool{
			PoolID: in.PoolID, Exclude: tried, Filter: in.Filter, UnavailableMessage: in.UnavailableMessage,
		})
		if err != nil {
			// After the first attempt the transport failure is the useful error, not "no healthy gateways".
			if lastErr == nil {
				return "", err
			}
			break
		}
		tried[selected.ID()] = true

		tracked := &tunnel.Attempt{}
		err = operation(tunnel.WithAttempt(ctx, tracked), selected.ID())
		if err == nil {
			return selected.ID(), nil
		}
		// Consumers rewrap tunnel errors in their own, so the attempt's flags are the only reliable
		// signal that nothing reached the target.
		if !tracked.Replayable() {
			return "", err
		}
		lastErr = err
		s.logger.WarnContext(ctx, "Gateway unreachable, retrying on another pool member",
			"poolId", in.PoolID, "gatewayId", selected.ID(), "attempt", attempt, "error", err)
	}
	if lastErr == nil {
		return "", errutil.BadRequest("Failed to reach any gateway in the pool.")
	}
	return "", lastErr
}

// ResolveEffectiveGatewayID is gatewayID as is, else a healthy pool member; empty when neither is set.
func (s *RoutingService) ResolveEffectiveGatewayID(ctx context.Context, gatewayID, gatewayPoolID string, filter MemberFilter, unavailableMessage string) (string, error) {
	if gatewayID != "" {
		return gatewayID, nil
	}
	if gatewayPoolID == "" {
		return "", nil
	}
	picked, err := s.SelectGatewayFromPool(ctx, SelectFromPool{PoolID: gatewayPoolID, Filter: filter, UnavailableMessage: unavailableMessage})
	if err != nil {
		return "", err
	}
	return picked.ID(), nil
}
