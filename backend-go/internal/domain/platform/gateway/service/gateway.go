package service

import (
	"context"
	"log/slog"
	"strings"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// GatewayUsage reads what is bound to a gateway, through the consumers that store its id.
type GatewayUsage interface {
	ListForGateway(ctx context.Context, gatewayID string) (*models.ConnectedResources, error)
	ListAppConnectionsForGateway(ctx context.Context, gatewayID string) ([]models.ConnectedAppConnection, error)
	ListIacProjectsForGateway(ctx context.Context, gatewayID string) ([]models.ConnectedIacProject, error)
	CountForGateways(ctx context.Context, gatewayIDs []string) (map[string]int, error)
}

// AuthMethod is how a gateway signs in, as Resource Auth describes it. View is Resource Auth's
// own view, passed through to the handler untouched.
type AuthMethod struct {
	View      any
	CanRevoke bool
}

// GatewayAuthMethods is the part of Resource Auth a gateway read needs. Find returns nil when
// nothing is configured.
type GatewayAuthMethods interface {
	Find(ctx context.Context, gateway *models.Gateway, from pgtx.ReadFrom) (*AuthMethod, error)
}

// KubernetesAuthSetup is the part of Resource Auth a new gateway's Kubernetes auth goes through
// before the insert transaction: KMS and the cluster are never called inside it.
type KubernetesAuthSetup interface {
	PreflightKubernetes(ctx context.Context, orgID string, config *resourceauth.KubernetesDestinationInput, proxyResolver resourceauth.KubernetesProxyResolver) error
	EncryptKubernetesSecrets(ctx context.Context, orgID string, caCertificate, tokenReviewerJwt *string) (resourceauth.EncryptedKubernetesSecrets, error)
}

// GatewayAuthBinder binds a new gateway's auth method in the transaction that inserts the gateway.
type GatewayAuthBinder interface {
	Bind(ctx context.Context, resource resourceauthmodels.ResourceRef, authMethod *resourceauth.BindInput) error
}

// GatewayStores are the stores a gateway transaction writes through.
type GatewayStores struct {
	Gateways store.Gateways
	Locks    store.Locks
}

// ReportedLoad keeps the channel count a gateway last reported, which pool selection reads.
type ReportedLoad interface {
	RecordReportedLoad(ctx context.Context, gatewayID string, activeChannels int) error
}

type GatewayDeps struct {
	Tx          pgtx.Runner[GatewayStores]
	Gateways    store.Gateways
	License     License
	AuthBinder  func(tx *pgtx.Tx) GatewayAuthBinder
	Usage       GatewayUsage
	Permission  Permission
	Reviewers   KubernetesReviewers
	AuthMethods GatewayAuthMethods
	Load        ReportedLoad
	Relays      store.Relays
	OrgCAs      GatewayCAs
	RelayCreds  GatewayRelayCredentials
	Hosts       DirectAddressHosts
	Connections PlatformConnections
	Probe       GatewayProbe
	OrgCiphers  OrgCiphers
	IsCloud     bool
	Kubernetes  KubernetesAuthSetup
	Review      KubernetesGatewayReview
	Attach      KubernetesProxyAttach
}

// GatewayService manages an org's gateways. Spec: ee/services/gateways/service.ts.
type GatewayService struct {
	logger *slog.Logger
	deps   *GatewayDeps
}

func NewGatewayService(_ context.Context, logger *slog.Logger, deps *GatewayDeps) *GatewayService {
	return &GatewayService{logger: logger, deps: deps}
}

type GatewayListItem struct {
	store.GatewayListItem
	ConnectedResourcesCount int
}

type GatewayDetail struct {
	store.GatewayWithOrgName
	AuthMethod AuthMethod
}

type GatewayRename struct {
	// Gateway is nil when the gateway was deleted between the check and the write.
	Gateway      *models.Gateway
	PreviousName string
}

type ReportedMetrics struct {
	GatewayID      string
	ActiveChannels int
}

func gatewayNotFound(id string) error {
	return errutil.NotFound("Gateway %s not found", id)
}

// findInOrg loads the gateway before the permission check, as the TS service does: a gateway of
// another org is a 404 whatever the caller may do in its own.
func (s *GatewayService) findInOrg(ctx context.Context, actor *auth.Identity, gatewayID string, action Action) (*models.Gateway, error) {
	gateway, err := s.deps.Gateways.FindInOrg(ctx, gatewayID, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	if gateway == nil {
		return nil, gatewayNotFound(gatewayID)
	}
	if err := s.deps.Permission.Assert(ctx, actor, action, SubjectGateway); err != nil {
		return nil, err
	}
	return gateway, nil
}

func (s *GatewayService) List(ctx context.Context, actor *auth.Identity) ([]GatewayListItem, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionListGateways, SubjectGateway); err != nil {
		return nil, err
	}
	gateways, err := s.deps.Gateways.ListByOrg(ctx, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	if len(gateways) == 0 {
		return []GatewayListItem{}, nil
	}
	ids := make([]string, len(gateways))
	for i, gateway := range gateways {
		ids[i] = gateway.Gateway.ID()
	}
	counts, err := s.deps.Usage.CountForGateways(ctx, ids)
	if err != nil {
		return nil, err
	}
	items := make([]GatewayListItem, len(gateways))
	for i, gateway := range gateways {
		items[i] = GatewayListItem{GatewayListItem: gateway, ConnectedResourcesCount: counts[gateway.Gateway.ID()]}
	}
	return items, nil
}

func (s *GatewayService) Get(ctx context.Context, actor *auth.Identity, gatewayID string) (*GatewayDetail, error) {
	found, err := s.deps.Gateways.FindWithOrgName(ctx, gatewayID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if found == nil {
		return nil, gatewayNotFound(gatewayID)
	}
	if err := s.deps.Permission.Assert(ctx, actor, ActionListGateways, SubjectGateway); err != nil {
		return nil, err
	}
	if !found.Gateway.InOrg(actor.OrgID.String()) {
		return nil, gatewayNotFound(gatewayID)
	}
	authMethod, err := s.deps.AuthMethods.Find(ctx, found.Gateway, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if authMethod == nil {
		return nil, errutil.NotFound("Gateway has no auth method configured")
	}
	return &GatewayDetail{GatewayWithOrgName: *found, AuthMethod: *authMethod}, nil
}

func (s *GatewayService) ConnectedResources(ctx context.Context, actor *auth.Identity, gatewayID string) (*models.ConnectedResources, error) {
	if _, err := s.findInOrg(ctx, actor, gatewayID, ActionListGateways); err != nil {
		return nil, err
	}
	return s.deps.Usage.ListForGateway(ctx, gatewayID)
}

// AssertNameAvailable lets a route refuse a taken name before it changes anything else.
func (s *GatewayService) AssertNameAvailable(ctx context.Context, actor *auth.Identity, gatewayID, name string) error {
	gateway, err := s.findInOrg(ctx, actor, gatewayID, ActionEditGateways)
	if err != nil {
		return err
	}
	if gateway.Name() == name {
		return nil
	}
	existing, err := s.deps.Gateways.FindByName(ctx, actor.OrgID.String(), name)
	if err != nil {
		return err
	}
	if existing != nil && existing.ID() != gatewayID {
		return errutil.BadRequest("A gateway named \"%s\" already exists", name)
	}
	return nil
}

func (s *GatewayService) Rename(ctx context.Context, actor *auth.Identity, gatewayID, name string) (*GatewayRename, error) {
	gateway, err := s.findInOrg(ctx, actor, gatewayID, ActionEditGateways)
	if err != nil {
		return nil, err
	}
	if gateway.Name() == name {
		return &GatewayRename{Gateway: gateway, PreviousName: name}, nil
	}
	renamed, err := s.deps.Gateways.Rename(ctx, gateway.ID(), name)
	if err != nil {
		return nil, err
	}
	return &GatewayRename{Gateway: renamed, PreviousName: gateway.Name()}, nil
}

func quoted(names []string) string {
	out := make([]string, len(names))
	for i, name := range names {
		out[i] = "'" + name + "'"
	}
	return strings.Join(out, ", ")
}

func (s *GatewayService) Delete(ctx context.Context, actor *auth.Identity, gatewayID string) (*models.Gateway, error) {
	gateway, err := s.findInOrg(ctx, actor, gatewayID, ActionDeleteGateways)
	if err != nil {
		return nil, err
	}

	dependents, err := s.reviewDependentNames(ctx, gateway.ID())
	if err != nil {
		return nil, err
	}
	if len(dependents) > 0 {
		return nil, errutil.BadRequest("Gateway '%s' reviews Kubernetes tokens for %s. Point those gateways at a different reviewer before deleting this one.",
			gateway.Name(), quoted(dependents))
	}

	// App connections have no foreign key to the gateway, so nothing else would refuse.
	appConnections, err := s.deps.Usage.ListAppConnectionsForGateway(ctx, gateway.ID())
	if err != nil {
		return nil, err
	}
	if len(appConnections) > 0 {
		names := make([]string, len(appConnections))
		for i, connection := range appConnections {
			names[i] = connection.Name
		}
		return nil, errutil.BadRequest("Gateway '%s' is used by app connection(s) %s. Remove the gateway from those connections, or select a different gateway on them, before deleting it.",
			gateway.Name(), quoted(names))
	}

	// The projects' foreign key is ON DELETE SET NULL, which would leave them with nowhere to run.
	iacProjects, err := s.deps.Usage.ListIacProjectsForGateway(ctx, gateway.ID())
	if err != nil {
		return nil, err
	}
	if len(iacProjects) > 0 {
		names := make([]string, len(iacProjects))
		for i, project := range iacProjects {
			names[i] = project.Name
		}
		return nil, errutil.BadRequest("Gateway '%s' runs infrastructure for project(s) %s. Choose a different gateway or pool in those projects' Infrastructure Management settings before deleting it.",
			gateway.Name(), quoted(names))
	}

	deleted, err := s.deps.Gateways.Delete(ctx, gateway.ID())
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, gatewayNotFound(gatewayID)
	}
	return deleted, nil
}

// reviewDependentNames names the gateways whose Kubernetes sign-in is reviewed through this one.
func (s *GatewayService) reviewDependentNames(ctx context.Context, gatewayID string) ([]string, error) {
	reviewers, err := s.deps.Reviewers.ListThroughGateway(ctx, gatewayID)
	if err != nil {
		return nil, err
	}
	var names []string
	for _, reviewer := range reviewers {
		if !reviewer.IsGateway {
			continue
		}
		dependent, err := s.deps.Gateways.FindByID(ctx, reviewer.ID, pgtx.Replica)
		if err != nil {
			return nil, err
		}
		if dependent != nil {
			names = append(names, dependent.Name())
		}
	}
	return names, nil
}

// ReportMetrics records the channel count a gateway agent reports about itself. The agent signs
// in as the gateway, or as the machine identity a legacy gateway registered with.
func (s *GatewayService) ReportMetrics(ctx context.Context, actor *auth.Identity, activeChannels int) (*ReportedMetrics, error) {
	var gateway *models.Gateway
	var err error
	if actor.Actor == auth.ActorTypeGateway {
		gateway, err = s.deps.Gateways.FindByID(ctx, actor.ActorID.String(), pgtx.Replica)
	} else {
		if err := s.deps.Permission.Assert(ctx, actor, ActionCreateGateways, SubjectGateway); err != nil {
			return nil, err
		}
		gateway, err = s.deps.Gateways.FindByIdentity(ctx, actor.ActorID.String(), actor.OrgID.String())
	}
	if err != nil {
		return nil, err
	}
	if gateway == nil || !gateway.InOrg(actor.OrgID.String()) {
		return nil, errutil.NotFound("Gateway with ID '%s' not found", actor.ActorID)
	}
	if err := s.deps.Load.RecordReportedLoad(ctx, gateway.ID(), activeChannels); err != nil {
		return nil, err
	}
	return &ReportedMetrics{GatewayID: gateway.ID(), ActiveChannels: activeChannels}, nil
}
