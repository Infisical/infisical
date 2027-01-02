package service

import (
	"context"
	"log/slog"
	"slices"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/pki"
	"github.com/infisical/api/internal/domain/platform/gateway/store"
	"github.com/infisical/api/internal/domain/platform/gateway/tunnel"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

const platformCertTTL = 5 * time.Minute

// ConnectionDetails is everything a tunnel needs to reach a gateway: its client certificate and,
// for each transport it may use, the address or the relay credentials.
type ConnectionDetails struct {
	GatewayID string
	// DirectAddress is empty when the dial must not go direct.
	DirectAddress string
	RelayHost     string
	Gateway       pki.GatewayClientCredentials
	Relay         *RelayClientCredentials
}

// OrgGatewayCAs finds an org's gateway CA set without creating it.
type OrgGatewayCAs interface {
	FindOrgCAs(ctx context.Context, orgID string) (*pki.OrgGatewayCASet, error)
}

// RelayClientCredentialIssuer issues the mTLS credentials a tunnel presents to a relay.
type RelayClientCredentialIssuer interface {
	CredentialsForClient(ctx context.Context, in RelayClientRequest) (*RelayClientCredentials, error)
}

type ConnectionDeps struct {
	Gateways store.Gateways
	CAs      OrgGatewayCAs
	Relays   RelayClientCredentialIssuer
}

// ConnectionService signs tunnel credentials for a gateway. It checks no permission: the caller
// must already own the binding. Spec: ee/services/gateway-connection/service.ts.
type ConnectionService struct {
	logger *slog.Logger
	deps   *ConnectionDeps
}

func NewConnectionService(_ context.Context, logger *slog.Logger, deps *ConnectionDeps) *ConnectionService {
	return &ConnectionService{logger: logger, deps: deps}
}

// PlatformTarget is where a server-side tunnel goes. Transport "" lets probe freshness decide.
type PlatformTarget struct {
	GatewayID  string
	TargetHost string
	TargetPort int
	// AdditionalTargetPorts are named in the signed certificate so the gateway need not trust a
	// port out of the request body.
	AdditionalTargetPorts []int
	Transport             models.Transport
}

type routingInfo struct {
	TargetHost  string `json:"targetHost"`
	TargetPort  int    `json:"targetPort"`
	TargetPorts []int  `json:"targetPorts,omitempty"`
}

// PlatformConnectionDetails returns nil when the gateway does not exist.
func (s *ConnectionService) PlatformConnectionDetails(ctx context.Context, target PlatformTarget) (*ConnectionDetails, error) {
	found, err := s.deps.Gateways.FindWithOrgName(ctx, target.GatewayID, pgtx.Replica)
	if err != nil || found == nil {
		return nil, err
	}
	gateway := found.Gateway
	cas, err := s.deps.CAs.FindOrgCAs(ctx, gateway.OrgID())
	if err != nil {
		return nil, err
	}
	resolution := gateway.Transports().Resolve(target.Transport, time.Now())
	if !resolution.HasTransport {
		name := string(target.Transport)
		if name == "" {
			name = "reachable"
		}
		return nil, errutil.BadRequest("Gateway does not have a %s transport configured", name)
	}

	routing := routingInfo{TargetHost: target.TargetHost, TargetPort: target.TargetPort}
	if allowed := allowedPorts(target.TargetPort, target.AdditionalTargetPorts); len(allowed) > 1 {
		routing.TargetPorts = allowed
	}
	credentials, err := pki.IssueGatewayClientCredentials(time.Now(), pki.GatewayClientRequest{
		OrgID: gateway.OrgID(), GatewayID: target.GatewayID, ActorType: string(auth.ActorTypePlatform), TTL: platformCertTTL,
		Claims: []pki.GatewayClaim{
			{OID: pki.OIDGatewayRoutingInfo, Value: routing},
			{OID: pki.OIDGatewayActor, Value: map[string]string{"type": string(auth.ActorTypePlatform)}},
		},
	}, cas)
	if err != nil {
		return nil, errutil.InternalServer("Failed to issue gateway credentials").WithErr(err)
	}

	details := &ConnectionDetails{GatewayID: target.GatewayID, Gateway: *credentials}
	if resolution.UseDirect && gateway.DirectAddress() != nil {
		details.DirectAddress = *gateway.DirectAddress()
	}
	if resolution.UseRelay && gateway.RelayID() != nil {
		if err := s.attachRelay(ctx, details, found, 0); err != nil {
			return nil, err
		}
	}
	return details, nil
}

// PAMActor is who opens a PAM session tunnel, as the gateway records it.
type PAMActor struct {
	Type string `json:"type"`
	ID   string `json:"id"`
	Name string `json:"name"`
}

type PAMTarget struct {
	GatewayID   string
	SessionID   string
	AccountType string
	// Duration is the certificate lifetime; zero means the platform default.
	Duration             time.Duration
	Host                 string
	Port                 int
	Actor                PAMActor
	ClientSupportsDirect bool
}

// PAMConnectionDetails returns nil when the gateway does not exist.
func (s *ConnectionService) PAMConnectionDetails(ctx context.Context, target PAMTarget) (*ConnectionDetails, error) {
	found, err := s.deps.Gateways.FindWithOrgName(ctx, target.GatewayID, pgtx.Replica)
	if err != nil || found == nil {
		return nil, err
	}
	gateway := found.Gateway
	cas, err := s.deps.CAs.FindOrgCAs(ctx, gateway.OrgID())
	if err != nil {
		return nil, err
	}
	resolution := gateway.Transports().ResolveForClient(target.ClientSupportsDirect, time.Now())
	if resolution.IsDirectOnlyForOlderClient {
		return nil, errutil.BadRequest("This gateway only supports direct connections. Upgrade the Infisical CLI to connect to it.")
	}
	if !resolution.HasTransport {
		if resolution.GatewayHasTransport {
			return nil, errutil.BadRequest("This gateway's connection transports are not supported by your client. Upgrade the Infisical CLI to connect to it.")
		}
		return nil, errutil.BadRequest("Gateway has no configured connection transport")
	}

	ttl := target.Duration
	if ttl == 0 {
		ttl = platformCertTTL
	}
	credentials, err := pki.IssueGatewayClientCredentials(time.Now(), pki.GatewayClientRequest{
		OrgID: gateway.OrgID(), GatewayID: target.GatewayID, ActorType: target.Actor.Type, TTL: ttl,
		Claims: []pki.GatewayClaim{
			{OID: pki.OIDGatewayRoutingInfo, Value: routingInfo{TargetHost: target.Host, TargetPort: target.Port}},
			{OID: pki.OIDGatewayActor, Value: target.Actor},
			// "resourceType" is the name the current CLI reads.
			{OID: pki.OIDPamInfo, Value: map[string]string{"sessionId": target.SessionID, "resourceType": target.AccountType}},
		},
	}, cas)
	if err != nil {
		return nil, errutil.InternalServer("Failed to issue gateway credentials").WithErr(err)
	}

	details := &ConnectionDetails{GatewayID: target.GatewayID, Gateway: *credentials}
	if resolution.AllowDirect && gateway.DirectAddress() != nil {
		details.DirectAddress = *gateway.DirectAddress()
	}
	if gateway.RelayID() != nil {
		if err := s.attachRelay(ctx, details, found, target.Duration); err != nil {
			return nil, err
		}
	}
	return details, nil
}

func (s *ConnectionService) attachRelay(ctx context.Context, details *ConnectionDetails, found *store.GatewayWithOrgName, duration time.Duration) error {
	gateway := found.Gateway
	relay, err := s.deps.Relays.CredentialsForClient(ctx, RelayClientRequest{
		RelayID: *gateway.RelayID(), OrgID: gateway.OrgID(), OrgName: found.OrgName,
		GatewayID: gateway.ID(), GatewayName: gateway.Name(), Duration: duration,
	})
	if err != nil {
		return err
	}
	details.RelayHost, details.Relay = relay.RelayHost, relay
	return nil
}

func allowedPorts(targetPort int, additional []int) []int {
	allowed := []int{}
	for _, port := range append([]int{targetPort}, additional...) {
		if port <= 0 || slices.Contains(allowed, port) {
			continue
		}
		allowed = append(allowed, port)
	}
	return allowed
}

// Target is the tunnel these details open.
func (d *ConnectionDetails) Target() tunnel.Target {
	target := tunnel.Target{GatewayID: d.GatewayID, DirectAddress: d.DirectAddress, RelayHost: d.RelayHost, Gateway: d.Gateway}
	if d.Relay != nil {
		target.Relay = &tunnel.RelayCredentials{
			ClientCertificate: d.Relay.ClientCertificate, ClientPrivateKey: d.Relay.ClientPrivateKey,
			ServerCertificateChain: d.Relay.ServerCertificateChain,
		}
	}
	return target
}
