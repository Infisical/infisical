package service

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	licensemodels "github.com/infisical/api/internal/domain/platform/license/models"
	resourceauthmodels "github.com/infisical/api/internal/domain/platform/resourceauth/models"
	resourceauth "github.com/infisical/api/internal/domain/platform/resourceauth/service"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// The heartbeat presents a throwaway client certificate: these stand in for a connecting gateway
// and, for an instance relay, an org.
const (
	heartbeatPlaceholderID = "00000000-0000-0000-0000-000000000000"
	heartbeatName          = "heartbeat"
	heartbeatCertTTL       = time.Minute
	heartbeatTimeout       = 15 * time.Second
)

// RelayServerCredentials are the TLS and SSH credentials a relay serves with.
type RelayServerCredentials struct {
	PKI RelayServerPKI
	SSH RelayServerSSH
}

type RelayServerPKI struct {
	ServerCertificate      string
	ServerPrivateKey       string
	ClientCertificateChain string
}

type RelayServerSSH struct {
	ServerCertificate string
	ServerPrivateKey  string
	ClientCAPublicKey string
}

// RelayClientCredentials let a client open an mTLS connection to a relay.
type RelayClientCredentials struct {
	RelayHost              string
	ClientCertificate      string
	ClientPrivateKey       string
	ServerCertificateChain string
}

type RelayClientRequest struct {
	RelayID     string
	OrgID       string
	OrgName     string
	GatewayID   string
	GatewayName string
	Duration    time.Duration
}

// RelayCredentials issues relay credentials from the relay certificate authorities: the
// instance CAs when orgID is nil, else the org's.
type RelayCredentials interface {
	IssueServerCredentials(ctx context.Context, host string, orgID *string) (*RelayServerCredentials, error)
	CredentialsForClient(ctx context.Context, in RelayClientRequest) (*RelayClientCredentials, error)
}

// RelayProbe opens an mTLS connection to a relay and fails when it is not reachable.
type RelayProbe interface {
	Probe(ctx context.Context, credentials *RelayClientCredentials, timeout time.Duration) error
}

// RelayHosts refuses a relay host Infisical must not connect to.
type RelayHosts interface {
	AssertRelayHostValid(ctx context.Context, host string) error
}

// RelayAuthMethods is the part of Resource Auth a relay read needs. Find returns nil when nothing
// is configured.
type RelayAuthMethods interface {
	Find(ctx context.Context, relay *models.Relay, from pgtx.ReadFrom) (*AuthMethod, error)
}

// RelayAuthBinder binds a new relay's auth method in the transaction that inserts the relay.
type RelayAuthBinder interface {
	Bind(ctx context.Context, resource resourceauthmodels.ResourceRef, authMethod *resourceauth.BindInput) error
}

type RelayStores struct {
	Relays store.Relays
}

type RelayDeps struct {
	Tx          pgtx.Runner[RelayStores]
	Relays      store.Relays
	Gateways    store.Gateways
	Permission  Permission
	License     License
	Hosts       RelayHosts
	Credentials RelayCredentials
	Probe       RelayProbe
	AuthMethods RelayAuthMethods
	AuthBinder  func(tx *pgtx.Tx) RelayAuthBinder
}

// RelayService manages relays. Spec: ee/services/relays/service.ts.
type RelayService struct {
	logger *slog.Logger
	deps   *RelayDeps
}

func NewRelayService(_ context.Context, logger *slog.Logger, deps *RelayDeps) *RelayService {
	return &RelayService{logger: logger, deps: deps}
}

type RelayDetail struct {
	Relay      *models.Relay
	AuthMethod AuthMethod
}

func relayNotFound(id string) error {
	return errutil.NotFound("Relay %s not found", id)
}

// RegisterOrgRelay is the legacy v1 registration of the relay bound to the calling machine identity.
func (s *RelayService) RegisterOrgRelay(ctx context.Context, actor *auth.Identity, name, host string) (*RelayServerCredentials, error) {
	if err := s.deps.Hosts.AssertRelayHostValid(ctx, host); err != nil {
		return nil, err
	}
	if err := s.deps.Permission.Assert(ctx, actor, ActionCreateRelays, SubjectRelay); err != nil {
		return nil, err
	}
	identityID, orgID := actor.ActorID.String(), actor.OrgID.String()
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, stores RelayStores, _ *pgtx.Tx) error {
		existing, err := stores.Relays.FindByIdentity(ctx, identityID, orgID)
		if err != nil {
			return err
		}
		if existing != nil {
			if existing.Host() != host || existing.Name() != name {
				return errutil.BadRequest("Machine identity already has an existing relay with the name %q and host %q. Delete the existing relay or use a different machine identity to register a new one.", existing.Name(), existing.Host())
			}
			return nil
		}
		relay, err := models.NewRelay(models.NewRelayInput{Name: name, Host: host, OrgID: &orgID, IdentityID: &identityID}, time.Now())
		if err != nil {
			return err
		}
		_, err = stores.Relays.Insert(ctx, relay)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.deps.Credentials.IssueServerCredentials(ctx, host, &orgID)
}

// RegisterInstanceRelay is the legacy v1 registration of a relay shared by every org. The router
// has already checked the caller against the relay auth secret.
func (s *RelayService) RegisterInstanceRelay(ctx context.Context, name, host string) (*RelayServerCredentials, error) {
	if err := s.deps.Hosts.AssertRelayHostValid(ctx, host); err != nil {
		return nil, err
	}
	err := s.deps.Tx.Run(ctx, func(ctx context.Context, stores RelayStores, _ *pgtx.Tx) error {
		existing, err := stores.Relays.FindByName(ctx, name, nil)
		if err != nil {
			return err
		}
		if existing != nil {
			if existing.Host() != host {
				_, err = stores.Relays.UpdateHost(ctx, existing.ID(), host)
			}
			return err
		}
		relay, err := models.NewRelay(models.NewRelayInput{Name: name, Host: host}, time.Now())
		if err != nil {
			return err
		}
		_, err = stores.Relays.Insert(ctx, relay)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.deps.Credentials.IssueServerCredentials(ctx, host, nil)
}

func (s *RelayService) Create(ctx context.Context, actor *auth.Identity, name, host string, authMethod resourceauth.SetMethodInput) (*RelayDetail, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionCreateRelays, SubjectRelay); err != nil {
		return nil, err
	}
	if err := s.deps.Hosts.AssertRelayHostValid(ctx, host); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	limits := s.deps.License.ResourceLimits(ctx, orgID)
	relay, err := models.NewRelay(models.NewRelayInput{Name: name, Host: host, OrgID: &orgID}, time.Now())
	if err != nil {
		return nil, err
	}
	resource := resourceauthmodels.ResourceRef{Type: resourceauthmodels.ResourceRelay, ID: relay.ID()}

	err = s.deps.Tx.Run(ctx, func(ctx context.Context, stores RelayStores, tx *pgtx.Tx) error {
		if limits.Max(licensemodels.ResourceRelaysPerOrg) != nil {
			used, err := stores.Relays.CountInOrgTree(ctx, actor.RootOrgID.String())
			if err != nil {
				return err
			}
			if err := limits.AssertWithin(licensemodels.ResourceRelaysPerOrg, used, 1, func(limitMax int) string {
				return fmt.Sprintf("Your organization and its sub-organizations already have the maximum of %d relays. Delete relays you no longer use before creating another.", limitMax)
			}); err != nil {
				return err
			}
		}
		inserted, err := stores.Relays.Insert(ctx, relay)
		if err != nil {
			return err
		}
		relay = inserted
		return s.deps.AuthBinder(tx).Bind(ctx, resource, &resourceauth.BindInput{SetMethodInput: authMethod})
	})
	if err != nil {
		return nil, err
	}
	// The bind just committed, so a lagging replica could still miss it.
	found, err := s.deps.AuthMethods.Find(ctx, relay, pgtx.Primary)
	if err != nil {
		return nil, err
	}
	// The legacy router answered this with a 401; kept.
	if found == nil {
		return nil, errutil.Unauthorized("Auth method missing after create")
	}
	return &RelayDetail{Relay: relay, AuthMethod: *found}, nil
}

func (s *RelayService) UpdateHost(ctx context.Context, actor *auth.Identity, relayID, host string) (*models.Relay, error) {
	if _, err := s.FindInOrg(ctx, relayID, actor.OrgID.String()); err != nil {
		return nil, err
	}
	if err := s.deps.Permission.Assert(ctx, actor, ActionEditRelays, SubjectRelay); err != nil {
		return nil, err
	}
	if err := s.deps.Hosts.AssertRelayHostValid(ctx, host); err != nil {
		return nil, err
	}
	updated, err := s.deps.Relays.UpdateHost(ctx, relayID, host)
	if err != nil {
		return nil, err
	}
	if updated == nil {
		return nil, relayNotFound(relayID)
	}
	return updated, nil
}

func (s *RelayService) Delete(ctx context.Context, actor *auth.Identity, id string) (*models.Relay, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionDeleteRelays, SubjectRelay); err != nil {
		return nil, err
	}
	relay, err := s.deps.Relays.FindByID(ctx, id, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if relay == nil || !relay.InOrg(actor.OrgID.String()) {
		return nil, errutil.NotFound("Relay not found")
	}
	deleted, err := s.deps.Relays.Delete(ctx, id)
	if err != nil {
		return nil, err
	}
	if deleted == nil {
		return nil, errutil.NotFound("Relay not found")
	}
	return deleted, nil
}

// List returns the instance relays first, then the actor's org relays. A gateway lists them
// without a permission check.
func (s *RelayService) List(ctx context.Context, actor *auth.Identity) ([]*models.Relay, error) {
	if actor.Actor != auth.ActorTypeGateway {
		if err := s.deps.Permission.Assert(ctx, actor, ActionListRelays, SubjectRelay); err != nil {
			return nil, err
		}
	}
	instanceRelays, err := s.deps.Relays.List(ctx, nil)
	if err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	orgRelays, err := s.deps.Relays.List(ctx, &orgID)
	if err != nil {
		return nil, err
	}
	return append(instanceRelays, orgRelays...), nil
}

// FindInOrg checks no permission.
func (s *RelayService) FindInOrg(ctx context.Context, relayID, orgID string) (*models.Relay, error) {
	relay, err := s.deps.Relays.FindInOrg(ctx, relayID, orgID)
	if err != nil {
		return nil, err
	}
	if relay == nil {
		return nil, relayNotFound(relayID)
	}
	return relay, nil
}

func (s *RelayService) Get(ctx context.Context, actor *auth.Identity, relayID string) (*RelayDetail, error) {
	relay, err := s.FindInOrg(ctx, relayID, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	if err := s.deps.Permission.Assert(ctx, actor, ActionListRelays, SubjectRelay); err != nil {
		return nil, err
	}
	return s.detail(ctx, relay)
}

// AuthMethodOf is Get for a relay the caller already loaded: the permission check comes first,
// as the login service's own auth method read orders it.
func (s *RelayService) AuthMethodOf(ctx context.Context, actor *auth.Identity, relay *models.Relay) (*RelayDetail, error) {
	if err := s.deps.Permission.Assert(ctx, actor, ActionListRelays, SubjectRelay); err != nil {
		return nil, err
	}
	return s.detail(ctx, relay)
}

func (s *RelayService) detail(ctx context.Context, relay *models.Relay) (*RelayDetail, error) {
	found, err := s.deps.AuthMethods.Find(ctx, relay, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if found == nil {
		return nil, errutil.NotFound("Relay has no auth method configured")
	}
	return &RelayDetail{Relay: relay, AuthMethod: *found}, nil
}

func (s *RelayService) ConnectedGateways(ctx context.Context, actor *auth.Identity, relayID string) ([]*models.Gateway, error) {
	if _, err := s.FindInOrg(ctx, relayID, actor.OrgID.String()); err != nil {
		return nil, err
	}
	if err := s.deps.Permission.Assert(ctx, actor, ActionListRelays, SubjectRelay); err != nil {
		return nil, err
	}
	return s.deps.Gateways.ListByRelay(ctx, relayID)
}

// findOrgRelayByID loads the org relay behind a relay access token.
func (s *RelayService) findOrgRelayByID(ctx context.Context, relayID string) (*models.Relay, error) {
	relay, err := s.deps.Relays.FindByID(ctx, relayID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if relay == nil || relay.IsInstanceRelay() {
		return nil, relayNotFound(relayID)
	}
	return relay, nil
}

// Connect issues server credentials to the relay named by its own access token.
func (s *RelayService) Connect(ctx context.Context, relayID string) (*RelayServerCredentials, error) {
	relay, err := s.findOrgRelayByID(ctx, relayID)
	if err != nil {
		return nil, err
	}
	return s.deps.Credentials.IssueServerCredentials(ctx, relay.Host(), relay.OrgID())
}

// Heartbeat probes the relay named by its own access token.
func (s *RelayService) Heartbeat(ctx context.Context, relayID string) error {
	relay, err := s.findOrgRelayByID(ctx, relayID)
	if err != nil {
		return err
	}
	orgID := *relay.OrgID()
	return s.probe(ctx, relay, orgID, orgID, relay.Name())
}

// HeartbeatByName is the legacy v1 heartbeat: with an actor for an org relay, without one for an
// instance relay.
func (s *RelayService) HeartbeatByName(ctx context.Context, actor *auth.Identity, name string) error {
	var actorOrgID *string
	if actor != nil {
		orgID := actor.OrgID.String()
		actorOrgID = &orgID
	}
	relay, err := s.deps.Relays.FindByName(ctx, name, actorOrgID)
	if err != nil {
		return err
	}
	if relay == nil {
		return errutil.NotFound("Relay with name %s not found.", name)
	}
	if relay.IsInstanceRelay() {
		return s.probe(ctx, relay, heartbeatPlaceholderID, heartbeatName, name)
	}
	if actorOrgID == nil || !relay.InOrg(*actorOrgID) {
		return errutil.Forbidden("You do not have permission to perform this action on this relay.")
	}
	if err := s.deps.Permission.Assert(ctx, actor, ActionCreateRelays, SubjectRelay); err != nil {
		return err
	}
	return s.probe(ctx, relay, *actorOrgID, *actorOrgID, name)
}

// probe reports the relay unreachable when the heartbeat cannot be written either, as legacy did.
func (s *RelayService) probe(ctx context.Context, relay *models.Relay, clientOrgID, clientOrgName, displayName string) error {
	credentials, err := s.deps.Credentials.CredentialsForClient(ctx, RelayClientRequest{
		RelayID: relay.ID(), OrgID: clientOrgID, OrgName: clientOrgName,
		GatewayID: heartbeatPlaceholderID, GatewayName: heartbeatName, Duration: heartbeatCertTTL,
	})
	if err != nil {
		return err
	}
	if err = s.deps.Probe.Probe(ctx, credentials, heartbeatTimeout); err == nil {
		err = s.deps.Relays.RecordHeartbeat(ctx, relay.ID(), time.Now())
	}
	if err != nil {
		return errutil.BadRequest("Relay %s is not reachable: %s", displayName, err.Error()).WithErrf("probing relay %s: %w", relay.ID(), err)
	}
	return nil
}
