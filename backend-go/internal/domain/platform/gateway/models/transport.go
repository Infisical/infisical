// Package models holds the gateway domain's entities: gateways, gateway pools, relays and the
// transport rules that decide how a gateway may be dialed.
//
// A gateway row is written column by column by agents, admins and the health cron at the same
// time, so Gateway has no change methods: the store writes columns and the rules here read them.
package models

import "time"

// Transport is a path to a gateway: straight to its direct address, or through a relay.
type Transport string

const (
	TransportDirect Transport = "direct"
	TransportRelay  Transport = "relay"
)

const (
	// HeartbeatBufferSeconds is the grace added to a gateway's heartbeat TTL before a probe counts as stale.
	HeartbeatBufferSeconds = 30
	// DefaultHeartbeatTTL is used for old gateways that don't report their interval.
	DefaultHeartbeatTTL = 1800
)

// Transports is what a gateway has configured and how fresh its direct probe is, which decide what a dial may use.
type Transports struct {
	DirectAddress   *string
	RelayID         *string
	DirectHeartbeat *time.Time
	HeartbeatTTL    *int
}

// ListOffered names the transports a registration or connection hands back, for its audit metadata.
func ListOffered(directAddress, relayHost string) []Transport {
	offered := []Transport{}
	if directAddress != "" {
		offered = append(offered, TransportDirect)
	}
	if relayHost != "" {
		offered = append(offered, TransportRelay)
	}
	return offered
}

func (t Transports) hasDirect() bool { return t.DirectAddress != nil && *t.DirectAddress != "" }
func (t Transports) hasRelay() bool  { return t.RelayID != nil && *t.RelayID != "" }

// IsDirectProbeHealthy treats a never-probed gateway as usable, so a freshly registered one is not locked out.
func (t Transports) IsDirectProbeHealthy(now time.Time) bool {
	if t.HeartbeatTTL != nil && *t.HeartbeatTTL == 0 {
		return false
	}
	if t.DirectHeartbeat == nil {
		return true
	}
	ttl := 0
	if t.HeartbeatTTL != nil {
		ttl = *t.HeartbeatTTL
	}
	staleAfter := time.Duration(ttl+HeartbeatBufferSeconds) * time.Second
	return now.Sub(*t.DirectHeartbeat) <= staleAfter
}

// Resolution says which transports a server-side dial may use.
type Resolution struct {
	UseDirect    bool
	UseRelay     bool
	HasTransport bool
}

// Resolve picks the transports for a dial. An explicit transport is honoured, because a health
// probe has to target one path; pass "" to let the probe freshness decide.
func (t Transports) Resolve(explicit Transport, now time.Time) Resolution {
	directUsable := t.hasDirect() && (explicit == TransportDirect || !t.hasRelay() || t.IsDirectProbeHealthy(now))
	useDirect := explicit != TransportRelay && directUsable
	// Relay credentials ride along even when direct is chosen, so a dial can retry before the probe goes stale.
	useRelay := explicit != TransportDirect && t.hasRelay()
	return Resolution{UseDirect: useDirect, UseRelay: useRelay, HasTransport: useDirect || useRelay}
}

// ClientResolution says which transports an end-user client (CLI) may be handed.
type ClientResolution struct {
	AllowDirect                bool
	UseDirect                  bool
	UseRelay                   bool
	HasTransport               bool
	IsDirectOnlyForOlderClient bool
	GatewayHasTransport        bool
}

// ResolveForClient skips a stale direct address only when the relay can take over; otherwise it is the client's only path.
func (t Transports) ResolveForClient(clientSupportsDirect bool, now time.Time) ClientResolution {
	allowDirect := clientSupportsDirect && (!t.hasRelay() || t.IsDirectProbeHealthy(now))
	useDirect := allowDirect && t.hasDirect()
	useRelay := t.hasRelay()
	return ClientResolution{
		AllowDirect:                allowDirect,
		UseDirect:                  useDirect,
		UseRelay:                   useRelay,
		HasTransport:               useDirect || useRelay,
		IsDirectOnlyForOlderClient: t.hasDirect() && !t.hasRelay() && !clientSupportsDirect,
		GatewayHasTransport:        t.hasDirect() || t.hasRelay(),
	}
}
