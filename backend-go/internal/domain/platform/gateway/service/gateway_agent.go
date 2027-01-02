package service

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"strings"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/pki"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/domain/platform/gateway/tunnel"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const tokenRevokedMessage = "Gateway token has been revoked"

// GatewayCAs creates the org's gateway CAs on first use.
type GatewayCAs interface {
	GetOrgCAs(ctx context.Context, orgID string) (*pki.OrgGatewayCASet, error)
}

type GatewayRelayCredentials interface {
	CredentialsForGateway(ctx context.Context, relayName, orgID, gatewayID, gatewayName string) (*RelayGatewayCredentials, error)
}

// DirectAddressHosts refuses a direct address pointing at Infisical's own infrastructure.
type DirectAddressHosts interface {
	AssertDirectAddressDialable(ctx context.Context, host string) error
}

type PlatformConnections interface {
	PlatformConnectionDetails(ctx context.Context, target PlatformTarget) (*ConnectionDetails, error)
}

type GatewayProbe interface {
	Probe(ctx context.Context, target tunnel.Target) (string, error)
}

// AgentConnect is what a gateway agent sends when it registers or connects.
type AgentConnect struct {
	RelayName     *string
	DirectAddress *string
	// TokenVersion is the gateway token's version, nil when the caller did not use a gateway token.
	TokenVersion *int
	UserAgent    string
}

// AgentCredentials are what a gateway agent needs to serve tunnels.
type AgentCredentials struct {
	GatewayID     string
	GatewayName   string
	DirectAddress *string
	RelayHost     *string
	Server        pki.GatewayServerCredentials
	SSH           *RelayGatewayCredentials
}

// Register is the agent's connect for a legacy identity-bound gateway: it creates the gateway the
// first time. An enrolled gateway, authenticated by its own token, just connects.
func (s *GatewayService) Register(ctx context.Context, actor *auth.Identity, name string, in AgentConnect) (*AgentCredentials, error) {
	if err := s.assertDirectAddressAllowed(ctx, in.DirectAddress); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	cas, err := s.deps.OrgCAs.GetOrgCAs(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if actor.Actor == auth.ActorTypeGateway {
		return s.connectAgent(ctx, orgID, actor.ActorID.String(), cas, in)
	}
	if err := s.deps.Permission.Assert(ctx, actor, ActionCreateGateways, SubjectGateway); err != nil {
		return nil, err
	}
	if name == "" {
		return nil, errutil.BadRequest("Gateway name is required")
	}
	if isEmpty(in.RelayName) && isEmpty(in.DirectAddress) {
		return nil, errutil.BadRequest("A relay name or direct address is required")
	}
	var relay *models.Relay
	if !isEmpty(in.RelayName) {
		if relay, err = s.findRelayByName(ctx, orgID, *in.RelayName); err != nil {
			return nil, err
		}
		if relay == nil {
			return nil, errutil.NotFound("Relay %s not found", *in.RelayName)
		}
	}
	report := models.ReportCLIVersion(in.UserAgent, time.Now())
	identityID := actor.ActorID.String()
	newGateway := models.NewGatewayInput{
		OrgID: orgID, Name: name, IdentityID: &identityID, DirectAddress: nonEmpty(in.DirectAddress),
		CLIVersion: report.Version, CLIVersionReportedAt: report.ReportedAt,
	}
	if relay != nil {
		relayID := relay.ID()
		newGateway.RelayID = &relayID
	}
	gateway, err := models.NewGateway(newGateway, time.Now())
	if err != nil {
		return nil, err
	}
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st GatewayStores, _ *pgtx.Tx) error {
		gateway, err = st.Gateways.UpsertForIdentity(ctx, gateway)
		return err
	})
	if err != nil {
		return nil, err
	}
	return s.issueAgentCredentials(ctx, orgID, cas, relay, gateway.ID(), gateway.Name(), gateway.DirectAddress())
}

// Connect is the agent's connect for an enrolled gateway (v3).
func (s *GatewayService) Connect(ctx context.Context, actor *auth.Identity, in AgentConnect) (*AgentCredentials, error) {
	if err := s.assertDirectAddressAllowed(ctx, in.DirectAddress); err != nil {
		return nil, err
	}
	orgID := actor.OrgID.String()
	cas, err := s.deps.OrgCAs.GetOrgCAs(ctx, orgID)
	if err != nil {
		return nil, err
	}
	if actor.Actor != auth.ActorTypeGateway {
		return nil, errutil.BadRequest("Invalid actor type for gateway connect")
	}
	return s.connectAgent(ctx, orgID, actor.ActorID.String(), cas, in)
}

// connectAgent rewrites the gateway's transports: an agent declares its full transport set on every
// connect, so a transport it omits is removed.
func (s *GatewayService) connectAgent(ctx context.Context, orgID, gatewayID string, cas *pki.OrgGatewayCASet, in AgentConnect) (*AgentCredentials, error) {
	gateway, err := s.deps.Gateways.FindByID(ctx, gatewayID, pgtx.Replica)
	if err != nil {
		return nil, err
	}
	if gateway == nil || !gateway.InOrg(orgID) {
		return nil, errutil.NotFound("Gateway %s not found", gatewayID)
	}
	directAddress := nonEmpty(in.DirectAddress)
	var relay *models.Relay
	switch {
	case !isEmpty(in.RelayName):
		if relay, err = s.findRelayByName(ctx, orgID, *in.RelayName); err != nil {
			return nil, err
		}
		if relay == nil {
			return nil, errutil.NotFound("Relay %s not found", *in.RelayName)
		}
	case directAddress == nil && gateway.RelayID() != nil:
		if relay, err = s.deps.Relays.FindByID(ctx, *gateway.RelayID(), pgtx.Replica); err != nil {
			return nil, err
		}
		if relay == nil {
			return nil, errutil.NotFound("No relay associated with this gateway")
		}
	case directAddress == nil:
		return nil, errutil.NotFound("No connection transport associated with this gateway")
	}

	// The write lands only while the token version this request authenticated with is current, so a
	// connect racing a revoke cannot undo it.
	if in.TokenVersion == nil {
		return nil, errutil.Unauthorized(tokenRevokedMessage)
	}
	rec := gateway.Record()
	report := models.ReportCLIVersion(in.UserAgent, time.Now())
	write := store.TransportWrite{
		DirectAddress: directAddress, WriteCLIVersion: true,
		CLIVersion: report.Version, CLIVersionReportedAt: report.ReportedAt,
	}
	if equalStrings(directAddress, rec.DirectAddress) {
		write.DirectHeartbeat = rec.DirectHeartbeat
	}
	if relay != nil {
		relayID := relay.ID()
		write.RelayID = &relayID
	}
	if equalStrings(write.RelayID, rec.RelayID) {
		write.Heartbeat = rec.Heartbeat
	}
	write.RearmOfflineAlert = gateway.RearmsOfflineAlert(
		rec.Heartbeat != nil && write.Heartbeat == nil, rec.DirectHeartbeat != nil && write.DirectHeartbeat == nil)
	written, err := s.deps.Gateways.WriteTransports(ctx, gateway.ID(), *in.TokenVersion, write)
	if err != nil {
		return nil, err
	}
	if !written {
		return nil, errutil.Unauthorized(tokenRevokedMessage)
	}
	return s.issueAgentCredentials(ctx, orgID, cas, relay, gateway.ID(), gateway.Name(), directAddress)
}

func (s *GatewayService) issueAgentCredentials(ctx context.Context, orgID string, cas *pki.OrgGatewayCASet, relay *models.Relay, gatewayID, gatewayName string, directAddress *string) (*AgentCredentials, error) {
	var direct *models.DirectAddress
	if directAddress != nil {
		parsed, err := models.NewDirectAddress(*directAddress)
		if err != nil {
			return nil, err
		}
		direct = &parsed
	}
	server, err := pki.IssueGatewayServerCredentials(time.Now(), orgID, gatewayID, direct, cas)
	if err != nil {
		return nil, errutil.InternalServer("Failed to issue gateway certificate").WithErrf("issuing gateway %s server certificate: %w", gatewayID, err)
	}
	credentials := &AgentCredentials{GatewayID: gatewayID, GatewayName: gatewayName, DirectAddress: directAddress, Server: *server}
	if relay != nil {
		ssh, err := s.deps.RelayCreds.CredentialsForGateway(ctx, relay.Name(), orgID, gatewayID, gatewayName)
		if err != nil {
			return nil, err
		}
		credentials.SSH = ssh
		credentials.RelayHost = &ssh.RelayHost
	}
	return credentials, nil
}

// assertDirectAddressAllowed runs once per connect rather than once per dial, since it resolves DNS.
func (s *GatewayService) assertDirectAddressAllowed(ctx context.Context, directAddress *string) error {
	if isEmpty(directAddress) {
		return nil
	}
	if s.deps.IsCloud {
		return errutil.BadRequest("Direct gateway connections are not available on Infisical Cloud")
	}
	parsed, err := models.NewDirectAddress(*directAddress)
	if err != nil {
		return err
	}
	return s.deps.Hosts.AssertDirectAddressDialable(ctx, parsed.Host())
}

func (s *GatewayService) findRelayByName(ctx context.Context, orgID, name string) (*models.Relay, error) {
	relay, err := s.deps.Relays.FindByName(ctx, name, &orgID)
	if err != nil || relay != nil {
		return relay, err
	}
	return s.deps.Relays.FindByName(ctx, name, nil)
}

// Heartbeat stores what the agent reports, then probes every transport it offers.
func (s *GatewayService) Heartbeat(ctx context.Context, actor *auth.Identity, capabilities json.RawMessage, userAgent string) error {
	if len(capabilities) == 0 || string(capabilities) == "null" {
		capabilities = json.RawMessage("{}")
	}
	cli := models.ReportCLIVersion(userAgent, time.Now())
	report := store.AgentReport{Capabilities: capabilities, CLIVersion: cli.Version, CLIVersionReportedAt: cli.ReportedAt}
	orgID := actor.OrgID.String()

	var gateway *models.Gateway
	var err error
	if actor.Actor == auth.ActorTypeGateway {
		gateway, err = s.deps.Gateways.FindByID(ctx, actor.ActorID.String(), pgtx.Replica)
		if err != nil {
			return err
		}
		if gateway == nil || !gateway.InOrg(orgID) {
			return errutil.NotFound("Gateway %s not found.", actor.ActorID)
		}
	} else {
		if err := s.deps.Permission.Assert(ctx, actor, ActionCreateGateways, SubjectGateway); err != nil {
			return err
		}
		gateway, err = s.deps.Gateways.FindByIdentity(ctx, actor.ActorID.String(), orgID)
		if err != nil {
			return err
		}
		if gateway == nil {
			return errutil.NotFound("Gateway for identity %s not found.", actor.ActorID)
		}
	}
	if err := s.deps.Gateways.SaveAgentReport(ctx, gateway.ID(), report); err != nil {
		return err
	}
	return s.probeAllTransports(ctx, gateway.ID())
}

// TriggerHeartbeat probes a gateway on demand.
func (s *GatewayService) TriggerHeartbeat(ctx context.Context, actor *auth.Identity, gatewayID string) error {
	gateway, err := s.deps.Gateways.FindInOrg(ctx, gatewayID, actor.OrgID.String())
	if err != nil {
		return err
	}
	if gateway == nil {
		return errutil.NotFound("Gateway %s not found", gatewayID)
	}
	if err := s.deps.Permission.Assert(ctx, actor, ActionListGateways, SubjectGateway); err != nil {
		return err
	}
	return s.probeAllTransports(ctx, gateway.ID())
}

func (s *GatewayService) probeAllTransports(ctx context.Context, gatewayID string) error {
	gateway, err := s.deps.Gateways.FindByID(ctx, gatewayID, pgtx.Replica)
	if err != nil {
		return err
	}
	if gateway == nil {
		return errutil.NotFound("Gateway %s not found", gatewayID)
	}
	transports := gateway.ConfiguredTransports()
	if len(transports) == 0 {
		return errutil.BadRequest("Gateway %s has no configured connection transport", gatewayID)
	}

	failures := make([]error, len(transports))
	var wg sync.WaitGroup
	for i, transport := range transports {
		wg.Add(1)
		go func() {
			defer wg.Done()
			failures[i] = s.probeTransport(ctx, gatewayID, transport)
		}()
	}
	wg.Wait()

	var firstFailure error
	for i, failure := range failures {
		if failure == nil {
			// One transport failing raises nothing, so log it or a broken direct path stays invisible.
			continue
		}
		s.logger.WarnContext(ctx, "gateway health probe failed", "gatewayId", gatewayID, "transport", transports[i], "error", failure)
		if firstFailure == nil {
			firstFailure = failure
		}
	}
	for _, failure := range failures {
		if failure == nil {
			return nil
		}
	}
	if err := s.deps.Gateways.RecordProbe(ctx, gatewayID, store.Probe{At: time.Now(), HeartbeatTTL: 0}); err != nil {
		return err
	}
	return firstFailure
}

func (s *GatewayService) probeTransport(ctx context.Context, gatewayID string, transport models.Transport) error {
	details, err := s.deps.Connections.PlatformConnectionDetails(ctx, PlatformTarget{
		GatewayID: gatewayID, TargetHost: "health-check", TargetPort: 443, Transport: transport,
	})
	if err != nil {
		return err
	}
	if details == nil {
		return errutil.NotFound("Gateway connection details for gateway %s not found.", gatewayID)
	}
	reply, err := s.deps.Probe.Probe(ctx, details.Target())
	if err != nil {
		return err
	}
	if reply == "" {
		return errutil.BadRequest("Gateway %s is not reachable", gatewayID)
	}
	return s.deps.Gateways.RecordProbe(ctx, gatewayID, store.Probe{
		Transport: transport, At: time.Now(), HeartbeatTTL: s.heartbeatTTL(ctx, gatewayID, reply),
	})
}

// heartbeatTTL reads {"status":"ok","heartbeatTTL":N} from new gateways; old ones answer PONG.
func (s *GatewayService) heartbeatTTL(ctx context.Context, gatewayID, reply string) int {
	if !strings.HasPrefix(reply, "{") {
		return models.DefaultHeartbeatTTL
	}
	var parsed struct {
		Status       string   `json:"status"`
		HeartbeatTTL *float64 `json:"heartbeatTTL"`
	}
	if err := json.Unmarshal([]byte(reply), &parsed); err != nil {
		s.logger.WarnContext(ctx, "Gateway health probe returned unparseable JSON, using default TTL",
			"gatewayId", gatewayID, "probeResponse", reply)
		return models.DefaultHeartbeatTTL
	}
	if parsed.Status == "ok" && parsed.HeartbeatTTL != nil && *parsed.HeartbeatTTL > 0 {
		return int(*parsed.HeartbeatTTL)
	}
	return models.DefaultHeartbeatTTL
}

// PamSessionKey returns the gateway's PAM session key, creating it on first use.
func (s *GatewayService) PamSessionKey(ctx context.Context, actor *auth.Identity) ([]byte, error) {
	// Gateway actors are already authenticated by their access token.
	isGateway := actor.Actor == auth.ActorTypeGateway
	if !isGateway {
		if err := s.deps.Permission.Assert(ctx, actor, ActionCreateGateways, SubjectGateway); err != nil {
			return nil, err
		}
	}
	// Fetched before the transaction: KMS must not hold a second pool connection while this one is open.
	cipher, err := s.deps.OrgCiphers.OrganizationCipher(ctx, actor.OrgID.String())
	if err != nil {
		return nil, err
	}
	var key []byte
	err = s.deps.Tx.Run(ctx, func(ctx context.Context, st GatewayStores, _ *pgtx.Tx) error {
		var gateway *models.Gateway
		var err error
		if isGateway {
			gateway, err = st.Gateways.FindByID(ctx, actor.ActorID.String(), pgtx.Primary)
		} else {
			// The identity lookup has no org filter, as it never had.
			gateway, err = st.Gateways.FindByIdentity(ctx, actor.ActorID.String(), "")
		}
		if err != nil {
			return err
		}
		if gateway == nil {
			return errutil.NotFound("Gateway not found")
		}
		if stored := gateway.Record().EncryptedPamSessionKey; len(stored) > 0 {
			key, err = cipher.Decrypt(stored)
			return err
		}
		if err := st.Locks.PamSessionKey(ctx, gateway.ID()); err != nil {
			return err
		}
		// Re-read under the lock: a request that waited on it must return the key the first one stored.
		locked, err := st.Gateways.FindByID(ctx, gateway.ID(), pgtx.Primary)
		if err != nil {
			return err
		}
		if locked != nil && len(locked.Record().EncryptedPamSessionKey) > 0 {
			key, err = cipher.Decrypt(locked.Record().EncryptedPamSessionKey)
			return err
		}
		key = make([]byte, 32)
		if _, err := rand.Read(key); err != nil {
			return err
		}
		encrypted, err := cipher.Encrypt(key)
		if err != nil {
			return err
		}
		return st.Gateways.SaveEncryptedPamSessionKey(ctx, gateway.ID(), encrypted)
	})
	if err != nil {
		return nil, err
	}
	return key, nil
}

func isEmpty(value *string) bool { return value == nil || *value == "" }

func nonEmpty(value *string) *string {
	if isEmpty(value) {
		return nil
	}
	return value
}

func equalStrings(a, b *string) bool {
	if a == nil || b == nil {
		return a == nil && b == nil
	}
	return *a == *b
}
