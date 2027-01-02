package models

import (
	"encoding/json"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// OfflineAlertMinSilenceSeconds: gateways check in every 180 seconds, and one failed check-in marks a
// gateway unreachable until the next one, so wait out a second miss before alerting.
const OfflineAlertMinSilenceSeconds = 2*180 + HeartbeatBufferSeconds

// GatewayRecord is a gateways_v2 row.
type GatewayRecord struct {
	ID                     string
	OrgID                  string
	IdentityID             *string
	RelayID                *string
	Name                   string
	Heartbeat              *time.Time
	EncryptedPamSessionKey []byte
	HealthAlertedAt        *time.Time
	TokenVersion           int
	HeartbeatTTL           *int
	Capabilities           json.RawMessage
	DirectAddress          *string
	DirectHeartbeat        *time.Time
	CLIVersion             *string
	CLIVersionReportedAt   *time.Time
	CreatedAt              time.Time
	UpdatedAt              time.Time
}

// Gateway is a gateway agent deployed in a customer network.
type Gateway struct{ rec GatewayRecord }

// NewGatewayInput is what a new gateway starts with. RelayID, DirectAddress and the CLI version are
// set only by the legacy identity registration, which writes them with the row.
type NewGatewayInput struct {
	OrgID                string
	Name                 string
	IdentityID           *string
	RelayID              *string
	DirectAddress        *string
	CLIVersion           *string
	CLIVersionReportedAt *time.Time
}

func NewGateway(in NewGatewayInput, now time.Time) (*Gateway, error) {
	if in.Name == "" {
		return nil, errutil.BadRequest("Gateway name is required")
	}
	return &Gateway{rec: GatewayRecord{
		ID: uuid.NewString(), OrgID: in.OrgID, Name: in.Name, IdentityID: in.IdentityID, RelayID: in.RelayID,
		DirectAddress: in.DirectAddress, CLIVersion: in.CLIVersion, CLIVersionReportedAt: in.CLIVersionReportedAt,
		CreatedAt: now, UpdatedAt: now,
	}}, nil
}

// RestoreGateway trusts stored data; only stores call it.
func RestoreGateway(rec GatewayRecord) *Gateway { return &Gateway{rec: rec} }

// Record returns a copy of the gateway's columns.
func (g *Gateway) Record() GatewayRecord { return g.rec }

func (g *Gateway) ID() string             { return g.rec.ID }
func (g *Gateway) OrgID() string          { return g.rec.OrgID }
func (g *Gateway) Name() string           { return g.rec.Name }
func (g *Gateway) IdentityID() *string    { return g.rec.IdentityID }
func (g *Gateway) RelayID() *string       { return g.rec.RelayID }
func (g *Gateway) DirectAddress() *string { return g.rec.DirectAddress }
func (g *Gateway) TokenVersion() int      { return g.rec.TokenVersion }

// InOrg reports whether the gateway belongs to orgID.
func (g *Gateway) InOrg(orgID string) bool { return g.rec.OrgID == orgID }

// Transports returns the dial rules for this gateway.
func (g *Gateway) Transports() Transports {
	return Transports{
		DirectAddress: g.rec.DirectAddress, RelayID: g.rec.RelayID,
		DirectHeartbeat: g.rec.DirectHeartbeat, HeartbeatTTL: g.rec.HeartbeatTTL,
	}
}

// ConfiguredTransports lists the transports to probe: whatever is configured now, fresh or not.
func (g *Gateway) ConfiguredTransports() []Transport {
	configured := []Transport{}
	if g.rec.DirectAddress != nil && *g.rec.DirectAddress != "" {
		configured = append(configured, TransportDirect)
	}
	if g.rec.RelayID != nil {
		configured = append(configured, TransportRelay)
	}
	return configured
}

// IsReachable is the twin of the store's reachable SQL: any configured transport with a fresh probe.
// A gateway never probed, or whose last probe round failed (heartbeatTTL 0), is not reachable.
func (g *Gateway) IsReachable(now time.Time) bool {
	ttl := 0
	if g.rec.HeartbeatTTL != nil {
		ttl = *g.rec.HeartbeatTTL
	}
	if ttl <= 0 {
		return false
	}
	fresh := func(probedAt *time.Time) bool {
		return probedAt != nil && probedAt.Add(time.Duration(ttl+HeartbeatBufferSeconds)*time.Second).After(now)
	}
	return (g.rec.DirectAddress != nil && fresh(g.rec.DirectHeartbeat)) || (g.rec.RelayID != nil && fresh(g.rec.Heartbeat))
}

// LastSeenAt is the last successful probe on any transport, nil when never probed.
func (g *Gateway) LastSeenAt() *time.Time {
	switch {
	case g.rec.Heartbeat == nil:
		return g.rec.DirectHeartbeat
	case g.rec.DirectHeartbeat == nil:
		return g.rec.Heartbeat
	case g.rec.DirectHeartbeat.After(*g.rec.Heartbeat):
		return g.rec.DirectHeartbeat
	default:
		return g.rec.Heartbeat
	}
}

// IsOfflineAlertDue is the twin of the store's claim check. A down gateway is due once per outage:
// the last alert must predate its last successful probe, which only moves forward when the gateway
// comes back. The hour floor caps a gateway that keeps flapping at one alert an hour.
func (g *Gateway) IsOfflineAlertDue(now time.Time) bool {
	lastSeen := g.LastSeenAt()
	if lastSeen == nil || g.IsReachable(now) {
		return false
	}
	if !lastSeen.Before(now.Add(-OfflineAlertMinSilenceSeconds * time.Second)) {
		return false
	}
	alertedAt := g.rec.HealthAlertedAt
	if alertedAt == nil {
		return true
	}
	return alertedAt.Before(*lastSeen) && alertedAt.Before(now.Add(-time.Hour))
}

// RearmsOfflineAlert reports whether clearing these heartbeats must also clear healthAlertedAt, so
// the next outage is still alerted. Clearing a heartbeat can move the last-seen time back before the
// last alert, which would hide the next outage. Re-arm only when a cleared heartbeat is newer than
// that alert, which proves the gateway recovered since; a restart that clears an older one keeps the
// hourly floor.
func (g *Gateway) RearmsOfflineAlert(clearsHeartbeat, clearsDirectHeartbeat bool) bool {
	alertedAt := g.rec.HealthAlertedAt
	if alertedAt == nil {
		return false
	}
	if clearsHeartbeat && g.rec.Heartbeat != nil && g.rec.Heartbeat.After(*alertedAt) {
		return true
	}
	return clearsDirectHeartbeat && g.rec.DirectHeartbeat != nil && g.rec.DirectHeartbeat.After(*alertedAt)
}
