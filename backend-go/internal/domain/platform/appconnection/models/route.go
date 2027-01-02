package models

import (
	"github.com/google/uuid"

	"github.com/infisical/api/internal/platform/errutil"
)

// GatewayRoute is how a connection reaches its service: directly, through one gateway, or through
// a gateway pool. Never both a gateway and a pool.
type GatewayRoute struct {
	GatewayID     *uuid.UUID
	GatewayPoolID *uuid.UUID
}

// RequestedRoute is a route change as a request states it. A target the request leaves out
// (Set false) stays as it is; one it sets to nil is cleared.
type RequestedRoute struct {
	Gateway     OptionalID
	GatewayPool OptionalID
}

// OptionalID tells "not sent" (Set false) from "sent as null" (Set true, ID nil).
type OptionalID struct {
	Set bool
	ID  *uuid.UUID
}

func (o OptionalID) names() bool { return o.Set && o.ID != nil }

// NewGatewayRoute refuses a route that names both a gateway and a pool.
func NewGatewayRoute(gatewayID, gatewayPoolID *uuid.UUID) (GatewayRoute, error) {
	if gatewayID != nil && gatewayPoolID != nil {
		return GatewayRoute{}, errutil.BadRequest("Cannot specify both a gateway and a gateway pool")
	}
	return GatewayRoute{GatewayID: gatewayID, GatewayPoolID: gatewayPoolID}, nil
}

// AssertSingleTarget refuses a request that names both a gateway and a pool.
func (r RequestedRoute) AssertSingleTarget() error {
	if r.Gateway.names() && r.GatewayPool.names() {
		return errutil.BadRequest("Cannot specify both a gateway and a gateway pool")
	}
	return nil
}

func (r GatewayRoute) IsDirect() bool { return r.GatewayID == nil && r.GatewayPoolID == nil }

func (r GatewayRoute) DiffersFrom(other GatewayRoute) bool {
	return !sameID(r.GatewayID, other.GatewayID) || !sameID(r.GatewayPoolID, other.GatewayPoolID)
}

// WithRequested is the route after a request: naming one target clears the other, and a target
// the request leaves out stays.
func (r GatewayRoute) WithRequested(req RequestedRoute) (GatewayRoute, error) {
	switch {
	case req.Gateway.Set && req.GatewayPool.Set:
		return NewGatewayRoute(req.Gateway.ID, req.GatewayPool.ID)
	case req.Gateway.Set:
		if req.Gateway.ID != nil {
			return GatewayRoute{GatewayID: req.Gateway.ID}, nil
		}
		return GatewayRoute{GatewayPoolID: r.GatewayPoolID}, nil
	case req.GatewayPool.Set:
		if req.GatewayPool.ID != nil {
			return GatewayRoute{GatewayPoolID: req.GatewayPool.ID}, nil
		}
		return GatewayRoute{GatewayID: r.GatewayID}, nil
	}
	return r, nil
}

func sameID(a, b *uuid.UUID) bool {
	if a == nil || b == nil {
		return a == b
	}
	return *a == *b
}
