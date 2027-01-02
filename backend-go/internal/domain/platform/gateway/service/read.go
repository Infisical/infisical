package service

import (
	"context"
	"log/slog"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type ReadDeps struct {
	Gateways store.Gateways
	Pools    store.Pools
	Relays   store.Relays
}

// ReadService is how other domains read gateways, pools and relays (gateway-read/service.ts).
// It checks no permission: the caller must already own the binding it is reading for.
type ReadService struct {
	logger *slog.Logger
	deps   *ReadDeps
}

func NewReadService(_ context.Context, logger *slog.Logger, deps *ReadDeps) *ReadService {
	return &ReadService{logger: logger, deps: deps}
}

// FindGateway returns nil when the gateway is gone. An empty orgID matches any org.
func (s *ReadService) FindGateway(ctx context.Context, gatewayID, orgID string) (*models.Gateway, error) {
	if orgID == "" {
		return s.deps.Gateways.FindByID(ctx, gatewayID, pgtx.Replica)
	}
	return s.deps.Gateways.FindInOrg(ctx, gatewayID, orgID)
}

// ListGateways drops unknown ids and gateways of other orgs.
func (s *ReadService) ListGateways(ctx context.Context, orgID string, gatewayIDs []string) ([]*models.Gateway, error) {
	if len(gatewayIDs) == 0 {
		return []*models.Gateway{}, nil
	}
	return s.deps.Gateways.ListByIDs(ctx, orgID, gatewayIDs, pgtx.Replica)
}

// GetGateway returns the gateway with its org's name, and a 404 when it is gone.
func (s *ReadService) GetGateway(ctx context.Context, gatewayID string) (*store.GatewayWithOrgName, error) {
	gateway, err := s.deps.Gateways.FindWithOrgName(ctx, gatewayID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if gateway == nil {
		return nil, gatewayNotFound(gatewayID)
	}
	return gateway, nil
}

// FindPool returns nil when the pool is gone. An empty orgID matches any org.
func (s *ReadService) FindPool(ctx context.Context, poolID, orgID string) (*models.Pool, error) {
	if orgID == "" {
		return s.deps.Pools.FindByID(ctx, poolID)
	}
	return s.deps.Pools.FindInOrg(ctx, poolID, orgID)
}

func (s *ReadService) FindGatewayByIdentity(ctx context.Context, identityID, orgID string) (*models.Gateway, error) {
	return s.deps.Gateways.FindByIdentity(ctx, identityID, orgID)
}

func (s *ReadService) ListPoolIDsForGateway(ctx context.Context, gatewayID string) ([]string, error) {
	return s.deps.Pools.ListPoolIDsForGateway(ctx, gatewayID)
}

type GatewayName struct {
	ID   string
	Name string
}

// ListGatewayNamesForAlert reads the primary: an empty result ends the alert event, so a
// lagging replica must not produce one.
func (s *ReadService) ListGatewayNamesForAlert(ctx context.Context, orgID string, gatewayIDs []string) ([]GatewayName, error) {
	if len(gatewayIDs) == 0 {
		return []GatewayName{}, nil
	}
	gateways, err := s.deps.Gateways.ListByIDs(ctx, orgID, gatewayIDs, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	names := make([]GatewayName, len(gateways))
	for i, gateway := range gateways {
		names[i] = GatewayName{ID: gateway.ID(), Name: gateway.Name()}
	}
	return names, nil
}

// TokenSubject is what the auth layer compares an access token against.
type TokenSubject struct {
	ID string
	// OrgID is nil for an instance relay.
	OrgID        *string
	TokenVersion int
}

// FindGatewayForToken returns nil when the gateway is gone.
func (s *ReadService) FindGatewayForToken(ctx context.Context, gatewayID string) (*TokenSubject, error) {
	gateway, err := s.deps.Gateways.FindByID(ctx, gatewayID, pgtx.Replica)
	if err != nil || gateway == nil {
		return nil, err
	}
	orgID := gateway.OrgID()
	return &TokenSubject{ID: gateway.ID(), OrgID: &orgID, TokenVersion: gateway.TokenVersion()}, nil
}

// FindRelayForToken returns nil when the relay is gone.
func (s *ReadService) FindRelayForToken(ctx context.Context, relayID string) (*TokenSubject, error) {
	relay, err := s.deps.Relays.FindByID(ctx, relayID, pgtx.Replica)
	if err != nil || relay == nil {
		return nil, err
	}
	return &TokenSubject{ID: relay.ID(), OrgID: relay.OrgID(), TokenVersion: relay.TokenVersion()}, nil
}

// RootOrgUsage is the gateway usage of a root org and its sub-orgs, as telemetry reports it.
type RootOrgUsage struct {
	store.RootOrgUsage
	OldestCLIVersion *string
	NewestCLIVersion *string
}

func (s *ReadService) UsageByRootOrg(ctx context.Context) ([]RootOrgUsage, error) {
	counts, err := s.deps.Gateways.ListUsageByRootOrg(ctx)
	if err != nil {
		return nil, err
	}
	usage := make([]RootOrgUsage, len(counts))
	for i, count := range counts {
		oldest, newest := models.OldestAndNewestRelease(count.CLIVersions)
		usage[i] = RootOrgUsage{RootOrgUsage: count, OldestCLIVersion: oldest, NewestCLIVersion: newest}
	}
	return usage, nil
}
