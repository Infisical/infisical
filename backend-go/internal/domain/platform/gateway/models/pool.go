package models

import (
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// PoolRecord is a gateway_pools row.
type PoolRecord struct {
	ID        string
	OrgID     string
	Name      string
	CreatedAt time.Time
	UpdatedAt time.Time
}

// Pool is a named set of an org's gateways that consumers bind to instead of one gateway, so a
// request can fail over.
type Pool struct{ rec PoolRecord }

func NewPool(orgID, name string, now time.Time) (*Pool, error) {
	if name == "" {
		return nil, errutil.BadRequest("Gateway pool name is required")
	}
	return &Pool{rec: PoolRecord{ID: uuid.NewString(), OrgID: orgID, Name: name, CreatedAt: now, UpdatedAt: now}}, nil
}

// RestorePool trusts stored data; only stores call it.
func RestorePool(rec PoolRecord) *Pool { return &Pool{rec: rec} }

func (p *Pool) Record() PoolRecord { return p.rec }
func (p *Pool) ID() string         { return p.rec.ID }
func (p *Pool) OrgID() string      { return p.rec.OrgID }
func (p *Pool) Name() string       { return p.rec.Name }

// PoolMembership is a gateway_pool_memberships row.
type PoolMembership struct {
	ID            string
	GatewayPoolID string
	GatewayID     string
	CreatedAt     time.Time
	UpdatedAt     time.Time
}
