package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// RelayHeartbeatStaleAfter: a relay whose last heartbeat is older than this is reported to its admins as possibly offline.
const RelayHeartbeatStaleAfter = time.Hour

// RelayRecord is a relays row.
type RelayRecord struct {
	ID              string
	OrgID           *string
	IdentityID      *string
	Name            string
	Host            string
	Heartbeat       *time.Time
	HealthAlertedAt *time.Time
	TokenVersion    int
	CreatedAt       time.Time
	UpdatedAt       time.Time
}

// Relay routes traffic between gateways and clients. An instance relay (no org) is shared by every
// org; an org relay belongs to one.
type Relay struct{ rec RelayRecord }

type NewRelayInput struct {
	Name       string
	Host       string
	OrgID      *string
	IdentityID *string
}

func NewRelay(in NewRelayInput, now time.Time) (*Relay, error) {
	if in.Name == "" {
		return nil, errutil.BadRequest("Relay name is required")
	}
	if in.Host == "" {
		return nil, errutil.BadRequest("Relay host is required")
	}
	return &Relay{rec: RelayRecord{
		ID: uuid.NewString(), OrgID: in.OrgID, IdentityID: in.IdentityID, Name: in.Name, Host: in.Host,
		CreatedAt: now, UpdatedAt: now,
	}}, nil
}

// RestoreRelay trusts stored data; only stores call it.
func RestoreRelay(rec RelayRecord) *Relay { return &Relay{rec: rec} }

func (r *Relay) Record() RelayRecord { return r.rec }
func (r *Relay) ID() string          { return r.rec.ID }
func (r *Relay) OrgID() *string      { return r.rec.OrgID }
func (r *Relay) Name() string        { return r.rec.Name }
func (r *Relay) Host() string        { return r.rec.Host }
func (r *Relay) TokenVersion() int   { return r.rec.TokenVersion }

func (r *Relay) IsInstanceRelay() bool { return r.rec.OrgID == nil }

// InOrg is false for an instance relay: it belongs to no org.
func (r *Relay) InOrg(orgID string) bool { return r.rec.OrgID != nil && *r.rec.OrgID == orgID }

// IdentityID is the machine identity a legacy relay registered with, or nil.
func (r *Relay) IdentityID() *string { return r.rec.IdentityID }

// IsHeartbeatStale: stale once the heartbeat is over an hour old, until an alert is sent; a newer
// heartbeat that goes stale again re-arms it.
func (r *Relay) IsHeartbeatStale(now time.Time) bool {
	if r.rec.Heartbeat == nil {
		return false
	}
	if !r.rec.Heartbeat.Before(now.Add(-RelayHeartbeatStaleAfter)) {
		return false
	}
	return r.rec.HealthAlertedAt == nil || r.rec.HealthAlertedAt.Before(*r.rec.Heartbeat)
}
