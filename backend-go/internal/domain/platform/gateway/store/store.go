// Package store defines persistence for gateways, relays, gateway pools and their certificate
// authorities, and the Postgres implementations.
//
// Lookups return (nil, nil) when nothing matches, and treat an id that is not a UUID as no match,
// so a malformed path parameter reads as "not found" instead of a database error.
package store

import (
	"context"
	"time"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

// GatewayWithOrgName is a gateway with the name of the org that owns it.
type GatewayWithOrgName struct {
	Gateway *models.Gateway
	OrgName string
}

// GatewayIdentity is the legacy machine identity a gateway registered with.
type GatewayIdentity struct {
	ID   string
	Name string
}

// GatewayListItem is a row of an org's gateway list.
type GatewayListItem struct {
	Gateway  *models.Gateway
	Identity *GatewayIdentity
}

// TransportWrite is what a gateway's connect writes. Heartbeats are written as given: nil clears one.
type TransportWrite struct {
	RelayID         *string
	DirectAddress   *string
	Heartbeat       *time.Time
	DirectHeartbeat *time.Time
	// CLIVersion and CLIVersionReportedAt are written only when WriteCLIVersion is set.
	WriteCLIVersion      bool
	CLIVersion           *string
	CLIVersionReportedAt *time.Time
	// RearmOfflineAlert clears healthAlertedAt.
	RearmOfflineAlert bool
}

// AgentReport is what a gateway reports about itself on a heartbeat.
type AgentReport struct {
	// Capabilities is a JSON object; empty is stored as {}.
	Capabilities         []byte
	CLIVersion           *string
	CLIVersionReportedAt *time.Time
}

// Probe is the outcome of a heartbeat probe. Transport "" records only the TTL: a TTL of 0 marks
// every transport down.
type Probe struct {
	Transport    models.Transport
	At           time.Time
	HeartbeatTTL int
}

// OfflineCandidate is a gateway that looks due for an offline alert.
type OfflineCandidate struct {
	ID    string
	OrgID string
	Name  string
}

// OfflineClaim is a gateway whose offline alert this caller now owns.
type OfflineClaim struct {
	ID         string
	OrgID      string
	Name       string
	LastSeenAt time.Time
}

// RootOrgUsage counts the gateways of an org tree, for the usage report.
type RootOrgUsage struct {
	RootOrgID                        string
	Gateways                         int
	ReachableGateways                int
	DirectOnlyGateways               int
	RelayOnlyGateways                int
	DirectAndRelayGateways           int
	GatewaysWithUnreportedCLIVersion int
	GatewaysWithUnknownCLIVersion    int
	CLIVersions                      []string
}

// Gateways persists gateways_v2. Every implementation must pass gatewaytest.RunGatewayStoreContract.
type Gateways interface {
	FindByID(ctx context.Context, id string, from pgtx.ReadFrom) (*models.Gateway, error)
	FindWithOrgName(ctx context.Context, id string, from pgtx.ReadFrom) (*GatewayWithOrgName, error)
	FindInOrg(ctx context.Context, id, orgID string) (*models.Gateway, error)
	FindByName(ctx context.Context, orgID, name string) (*models.Gateway, error)
	// FindByIdentity matches any org when orgID is empty.
	FindByIdentity(ctx context.Context, identityID, orgID string) (*models.Gateway, error)
	ListByOrg(ctx context.Context, orgID string) ([]GatewayListItem, error)
	ListByIDs(ctx context.Context, orgID string, ids []string, from pgtx.ReadFrom) ([]*models.Gateway, error)
	ListByRelay(ctx context.Context, relayID string) ([]*models.Gateway, error)
	// CountInOrgTree counts on the primary: it guards the gateway limit inside the create transaction.
	CountInOrgTree(ctx context.Context, orgID string) (int, error)
	// Insert refuses a name already used in the org with a 400.
	Insert(ctx context.Context, gateway *models.Gateway) (*models.Gateway, error)
	// UpsertForIdentity inserts the gateway, or rewrites the row its identity already owns.
	UpsertForIdentity(ctx context.Context, gateway *models.Gateway) (*models.Gateway, error)
	Rename(ctx context.Context, id, name string) (*models.Gateway, error)
	// WriteTransports writes only while the gateway's token version is still tokenVersion, so an
	// agent whose token was revoked mid-request cannot write. It reports whether a row matched.
	WriteTransports(ctx context.Context, id string, tokenVersion int, write TransportWrite) (bool, error)
	SaveAgentReport(ctx context.Context, id string, report AgentReport) error
	RecordProbe(ctx context.Context, id string, probe Probe) error
	// BumpTokenVersion increments the token version and clears both heartbeats and the TTL. It
	// returns the new version, or nil when the gateway is gone.
	BumpTokenVersion(ctx context.Context, id string) (*int, error)
	ClearTransports(ctx context.Context, id string) error
	SaveEncryptedPamSessionKey(ctx context.Context, id string, encryptedKey []byte) error
	// Delete refuses with a 400 while a resource still references the gateway.
	Delete(ctx context.Context, id string) (*models.Gateway, error)
	ListOfflineDue(ctx context.Context) ([]OfflineCandidate, error)
	// ClaimOfflineAlerts re-checks the due rule on the primary and stamps healthAlertedAt. It must
	// run in a transaction: it sets a local statement timeout.
	ClaimOfflineAlerts(ctx context.Context, ids []string) ([]OfflineClaim, error)
	ListUsageByRootOrg(ctx context.Context) ([]RootOrgUsage, error)
}

// Relays persists relays. Every implementation must pass gatewaytest.RunRelayStoreContract.
type Relays interface {
	FindByID(ctx context.Context, id string, from pgtx.ReadFrom) (*models.Relay, error)
	FindInOrg(ctx context.Context, id, orgID string) (*models.Relay, error)
	// FindByName and List take a nil orgID for instance relays.
	FindByName(ctx context.Context, name string, orgID *string) (*models.Relay, error)
	FindByIdentity(ctx context.Context, identityID, orgID string) (*models.Relay, error)
	List(ctx context.Context, orgID *string) ([]*models.Relay, error)
	ListHeartbeatStale(ctx context.Context) ([]*models.Relay, error)
	// Insert refuses a name already used in the org with a 400.
	Insert(ctx context.Context, relay *models.Relay) (*models.Relay, error)
	// CountInOrgTree counts on the primary: it guards the relay limit inside the create transaction.
	CountInOrgTree(ctx context.Context, orgID string) (int, error)
	UpdateHost(ctx context.Context, id, host string) (*models.Relay, error)
	RecordHeartbeat(ctx context.Context, id string, at time.Time) error
	MarkHealthAlerted(ctx context.Context, ids []string, at time.Time) error
	// BumpTokenVersion increments the token version and clears the heartbeat. It returns the new
	// version, or nil when the relay is gone.
	BumpTokenVersion(ctx context.Context, id string) (*int, error)
	Delete(ctx context.Context, id string) (*models.Relay, error)
}

// PoolDetails is a row of an org's pool list.
type PoolDetails struct {
	Pool               *models.Pool
	MemberCount        int
	HealthyMemberCount int
	MemberGatewayIDs   []string
}

// PoolMember is what routing needs to know about a gateway in a pool.
type PoolMember struct {
	ID              string
	Name            string
	RelayID         *string
	Heartbeat       *time.Time
	HeartbeatTTL    *int
	DirectAddress   *string
	DirectHeartbeat *time.Time
}

// Pools persists gateway_pools and gateway_pool_memberships. Every implementation must pass
// gatewaytest.RunPoolStoreContract.
type Pools interface {
	FindByID(ctx context.Context, id string) (*models.Pool, error)
	FindInOrg(ctx context.Context, id, orgID string) (*models.Pool, error)
	// ListByOrgWithDetails orders by name.
	ListByOrgWithDetails(ctx context.Context, orgID string) ([]PoolDetails, error)
	ListMembers(ctx context.Context, poolID string) ([]PoolMember, error)
	// ListHealthyMembers returns the members that are reachable now.
	ListHealthyMembers(ctx context.Context, poolID string) ([]*models.Gateway, error)
	ListPoolIDsForGateway(ctx context.Context, gatewayID string) ([]string, error)
	// Insert refuses a name already used in the org with a 400.
	Insert(ctx context.Context, pool *models.Pool) (*models.Pool, error)
	// CountInOrgTree counts on the primary: it guards the pool limit inside the create transaction.
	CountInOrgTree(ctx context.Context, orgID string) (int, error)
	Rename(ctx context.Context, id, name string) (*models.Pool, error)
	// Delete refuses with a 400 while a consumer still references the pool.
	Delete(ctx context.Context, pool *models.Pool) error
	// AddMember refuses a gateway that is already a member with a 400.
	AddMember(ctx context.Context, poolID, gatewayID string) (*models.PoolMembership, error)
	RemoveMember(ctx context.Context, poolID, gatewayID string) (*models.PoolMembership, error)
}
