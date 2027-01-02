package models

import (
	"testing"
	"time"
)

var now = time.Date(2026, 1, 1, 12, 0, 0, 0, time.UTC)

func ago(d time.Duration) *time.Time { t := now.Add(-d); return &t }
func str(s string) *string           { return &s }
func num(n int) *int                 { return &n }

func TestNewGateway(t *testing.T) {
	gateway, err := NewGateway(NewGatewayInput{OrgID: "org", Name: "gw"}, now)
	if err != nil {
		t.Fatal(err)
	}
	rec := gateway.Record()
	if rec.ID == "" || rec.TokenVersion != 0 || rec.Heartbeat != nil || rec.DirectHeartbeat != nil || rec.HealthAlertedAt != nil {
		t.Errorf("a new gateway starts unprobed at token version 0, got %+v", rec)
	}
	if _, err := NewGateway(NewGatewayInput{OrgID: "org", Name: ""}, now); err == nil || err.Error() != "Gateway name is required" {
		t.Errorf("empty name: got %v", err)
	}
}

func TestGateway_ConfiguredTransports(t *testing.T) {
	both := RestoreGateway(GatewayRecord{DirectAddress: str("gw:8443"), RelayID: str("relay")})
	if got := both.ConfiguredTransports(); len(got) != 2 || got[0] != TransportDirect || got[1] != TransportRelay {
		t.Errorf("got %v", got)
	}
	if got := RestoreGateway(GatewayRecord{}).ConfiguredTransports(); len(got) != 0 {
		t.Errorf("got %v", got)
	}
}

func TestGateway_IsReachable(t *testing.T) {
	cases := []struct {
		name string
		rec  GatewayRecord
		want bool
	}{
		{"fresh relay probe", GatewayRecord{RelayID: str("r"), Heartbeat: ago(time.Minute), HeartbeatTTL: num(180)}, true},
		{"fresh direct probe", GatewayRecord{DirectAddress: str("a:1"), DirectHeartbeat: ago(time.Minute), HeartbeatTTL: num(180)}, true},
		{"probe inside the buffer", GatewayRecord{RelayID: str("r"), Heartbeat: ago(200 * time.Second), HeartbeatTTL: num(180)}, true},
		{"probe past ttl plus buffer", GatewayRecord{RelayID: str("r"), Heartbeat: ago(211 * time.Second), HeartbeatTTL: num(180)}, false},
		{"never probed", GatewayRecord{RelayID: str("r"), HeartbeatTTL: num(180)}, false},
		{"ttl 0 marks every transport down", GatewayRecord{RelayID: str("r"), Heartbeat: ago(time.Second), HeartbeatTTL: num(0)}, false},
		{"no ttl reported", GatewayRecord{RelayID: str("r"), Heartbeat: ago(time.Second)}, false},
		{"fresh probe on a transport no longer configured", GatewayRecord{DirectAddress: str("a:1"), Heartbeat: ago(time.Second), HeartbeatTTL: num(180)}, false},
		{"dual gateway with one path broken", GatewayRecord{DirectAddress: str("a:1"), RelayID: str("r"), DirectHeartbeat: ago(time.Hour), Heartbeat: ago(time.Second), HeartbeatTTL: num(180)}, true},
	}
	for _, tc := range cases {
		if got := RestoreGateway(tc.rec).IsReachable(now); got != tc.want {
			t.Errorf("%s: IsReachable = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestGateway_IsOfflineAlertDue(t *testing.T) {
	down := func(lastSeen time.Duration, alertedAt *time.Time) GatewayRecord {
		return GatewayRecord{RelayID: str("r"), Heartbeat: ago(lastSeen), HeartbeatTTL: num(180), HealthAlertedAt: alertedAt}
	}
	cases := []struct {
		name string
		rec  GatewayRecord
		want bool
	}{
		{"never probed", GatewayRecord{RelayID: str("r"), HeartbeatTTL: num(180)}, false},
		{"reachable", down(time.Minute, nil), false},
		{"down for less than two missed check-ins", down(300*time.Second, nil), false},
		{"down and never alerted", down(10*time.Minute, nil), true},
		{"already alerted this outage", down(3*time.Hour, ago(2*time.Hour)), false},
		{"recovered since the alert, and the alert is over an hour old", down(10*time.Minute, ago(2*time.Hour)), true},
		{"flapping: recovered since the alert, but alerted within the hour", down(10*time.Minute, ago(30*time.Minute)), false},
	}
	for _, tc := range cases {
		if got := RestoreGateway(tc.rec).IsOfflineAlertDue(now); got != tc.want {
			t.Errorf("%s: IsOfflineAlertDue = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestGateway_RearmsOfflineAlert(t *testing.T) {
	recovered := RestoreGateway(GatewayRecord{Heartbeat: ago(time.Minute), HealthAlertedAt: ago(time.Hour)})
	if !recovered.RearmsOfflineAlert(true, false) {
		t.Error("clearing a heartbeat newer than the last alert must re-arm")
	}
	if recovered.RearmsOfflineAlert(false, false) || recovered.RearmsOfflineAlert(false, true) {
		t.Error("clearing nothing, or a probe that was never set, must not re-arm")
	}
	stale := RestoreGateway(GatewayRecord{Heartbeat: ago(2 * time.Hour), HealthAlertedAt: ago(time.Hour)})
	if stale.RearmsOfflineAlert(true, true) {
		t.Error("a cleared heartbeat older than the alert keeps the stamp")
	}
	neverAlerted := RestoreGateway(GatewayRecord{Heartbeat: ago(time.Minute)})
	if neverAlerted.RearmsOfflineAlert(true, true) {
		t.Error("a gateway never alerted has nothing to re-arm")
	}
}

func TestGateway_LastSeenAt(t *testing.T) {
	if RestoreGateway(GatewayRecord{}).LastSeenAt() != nil {
		t.Error("never probed: want nil")
	}
	newer := ago(time.Minute)
	gateway := RestoreGateway(GatewayRecord{Heartbeat: ago(time.Hour), DirectHeartbeat: newer})
	if got := gateway.LastSeenAt(); got == nil || !got.Equal(*newer) {
		t.Errorf("want the newer probe, got %v", got)
	}
}

func TestNewRelay(t *testing.T) {
	relay, err := NewRelay(NewRelayInput{Name: "relay", Host: "relay.example.com", OrgID: str("org")}, now)
	if err != nil {
		t.Fatal(err)
	}
	if relay.IsInstanceRelay() || relay.TokenVersion() != 0 || relay.Record().Heartbeat != nil {
		t.Errorf("got %+v", relay.Record())
	}
	instance, _ := NewRelay(NewRelayInput{Name: "relay", Host: "relay.example.com"}, now)
	if !instance.IsInstanceRelay() {
		t.Error("a relay with no org is an instance relay")
	}
	if _, err := NewRelay(NewRelayInput{Host: "h"}, now); err == nil || err.Error() != "Relay name is required" {
		t.Errorf("empty name: got %v", err)
	}
	if _, err := NewRelay(NewRelayInput{Name: "n"}, now); err == nil || err.Error() != "Relay host is required" {
		t.Errorf("empty host: got %v", err)
	}
}

func TestRelay_IsHeartbeatStale(t *testing.T) {
	cases := []struct {
		name string
		rec  RelayRecord
		want bool
	}{
		{"never sent a heartbeat", RelayRecord{}, false},
		{"heartbeat within the hour", RelayRecord{Heartbeat: ago(59 * time.Minute)}, false},
		{"stale and never alerted", RelayRecord{Heartbeat: ago(2 * time.Hour)}, true},
		{"stale and already alerted", RelayRecord{Heartbeat: ago(2 * time.Hour), HealthAlertedAt: ago(time.Hour)}, false},
		{"came back and went stale again", RelayRecord{Heartbeat: ago(2 * time.Hour), HealthAlertedAt: ago(3 * time.Hour)}, true},
	}
	for _, tc := range cases {
		if got := RestoreRelay(tc.rec).IsHeartbeatStale(now); got != tc.want {
			t.Errorf("%s: IsHeartbeatStale = %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestNewPool(t *testing.T) {
	pool, err := NewPool("org", "pool", now)
	if err != nil || pool.ID() == "" || pool.OrgID() != "org" || pool.Name() != "pool" {
		t.Errorf("got %+v, %v", pool, err)
	}
	if _, err := NewPool("org", "", now); err == nil || err.Error() != "Gateway pool name is required" {
		t.Errorf("empty name: got %v", err)
	}
}

func TestTransports_IsDirectProbeHealthy(t *testing.T) {
	cases := []struct {
		name string
		t    Transports
		want bool
	}{
		{"never probed", Transports{HeartbeatTTL: num(180)}, true},
		{"inside the ttl", Transports{DirectHeartbeat: ago(time.Minute), HeartbeatTTL: num(180)}, true},
		{"inside the buffer", Transports{DirectHeartbeat: ago(205 * time.Second), HeartbeatTTL: num(180)}, true},
		{"past ttl plus buffer", Transports{DirectHeartbeat: ago(211 * time.Second), HeartbeatTTL: num(180)}, false},
		{"ttl 0 kill switch", Transports{HeartbeatTTL: num(0)}, false},
	}
	for _, tc := range cases {
		if got := tc.t.IsDirectProbeHealthy(now); got != tc.want {
			t.Errorf("%s: got %v, want %v", tc.name, got, tc.want)
		}
	}
}

func TestTransports_Resolve(t *testing.T) {
	staleDirect := ago(time.Hour)
	cases := []struct {
		name     string
		t        Transports
		explicit Transport
		want     Resolution
	}{
		{"direct-only dials direct", Transports{DirectAddress: str("a:1"), HeartbeatTTL: num(180)}, "", Resolution{true, false, true}},
		{"direct-only dials direct on a stale probe", Transports{DirectAddress: str("a:1"), DirectHeartbeat: staleDirect, HeartbeatTTL: num(180)}, "", Resolution{true, false, true}},
		{"relay-only dials the relay", Transports{RelayID: str("r")}, "", Resolution{false, true, true}},
		{"neither transport", Transports{}, "", Resolution{false, false, false}},
		{"healthy dual prefers direct and keeps the relay", Transports{DirectAddress: str("a:1"), RelayID: str("r"), DirectHeartbeat: ago(time.Minute), HeartbeatTTL: num(180)}, "", Resolution{true, true, true}},
		{"dual with a stale direct probe drops to the relay", Transports{DirectAddress: str("a:1"), RelayID: str("r"), DirectHeartbeat: staleDirect, HeartbeatTTL: num(180)}, "", Resolution{false, true, true}},
		{"explicit direct is used on a stale probe", Transports{DirectAddress: str("a:1"), RelayID: str("r"), DirectHeartbeat: staleDirect, HeartbeatTTL: num(180)}, TransportDirect, Resolution{true, false, true}},
		{"explicit relay is used when direct is healthy", Transports{DirectAddress: str("a:1"), RelayID: str("r"), HeartbeatTTL: num(180)}, TransportRelay, Resolution{false, true, true}},
		{"explicit direct on a relay-only gateway", Transports{RelayID: str("r")}, TransportDirect, Resolution{false, false, false}},
		{"ttl kill switch drops a dual gateway to its relay", Transports{DirectAddress: str("a:1"), RelayID: str("r"), HeartbeatTTL: num(0)}, "", Resolution{false, true, true}},
	}
	for _, tc := range cases {
		if got := tc.t.Resolve(tc.explicit, now); got != tc.want {
			t.Errorf("%s: got %+v, want %+v", tc.name, got, tc.want)
		}
	}
}

func TestTransports_ResolveForClient(t *testing.T) {
	dualStale := Transports{DirectAddress: str("a:1"), RelayID: str("r"), DirectHeartbeat: ago(time.Hour), HeartbeatTTL: num(180)}
	if got := dualStale.ResolveForClient(true, now); got.UseDirect || !got.UseRelay || !got.HasTransport {
		t.Errorf("a stale direct probe is skipped when the relay can take over: %+v", got)
	}
	directStale := Transports{DirectAddress: str("a:1"), DirectHeartbeat: ago(time.Hour), HeartbeatTTL: num(180)}
	if got := directStale.ResolveForClient(true, now); !got.UseDirect {
		t.Errorf("a stale direct probe is still used when it is the only path: %+v", got)
	}
	dual := Transports{DirectAddress: str("a:1"), RelayID: str("r"), HeartbeatTTL: num(180)}
	if got := dual.ResolveForClient(false, now); got.UseDirect || !got.UseRelay {
		t.Errorf("an older CLI gets the relay and never the direct address: %+v", got)
	}
	directOnly := Transports{DirectAddress: str("a:1"), HeartbeatTTL: num(180)}
	if got := directOnly.ResolveForClient(false, now); got.HasTransport || !got.IsDirectOnlyForOlderClient || !got.GatewayHasTransport {
		t.Errorf("an older CLI against a direct-only gateway is told to upgrade: %+v", got)
	}
	if got := (Transports{}).ResolveForClient(true, now); got.HasTransport || got.GatewayHasTransport || got.IsDirectOnlyForOlderClient {
		t.Errorf("a gateway with no transport is reported as such: %+v", got)
	}
}

func TestListOffered(t *testing.T) {
	if got := ListOffered("a:1", "relay.example.com"); len(got) != 2 || got[0] != TransportDirect || got[1] != TransportRelay {
		t.Errorf("got %v", got)
	}
	if got := ListOffered("", ""); got == nil || len(got) != 0 {
		t.Errorf("want an empty list, got %v", got)
	}
}
