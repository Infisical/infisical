package service

import (
	"context"
	"crypto/x509"
	"encoding/json"
	"encoding/pem"
	"errors"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	"github.com/infisical/api/internal/domain/platform/gateway/pki"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
	"github.com/infisical/api/internal/domain/platform/gateway/tunnel"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type fakeProbe struct {
	reply string
	err   error
	seen  []tunnel.Target
}

func (p *fakeProbe) Probe(_ context.Context, target tunnel.Target) (string, error) {
	p.seen = append(p.seen, target)
	return p.reply, p.err
}

type anyDirectHost struct{ err error }

func (h anyDirectHost) AssertDirectAddressDialable(context.Context, string) error { return h.err }

type agentHarness struct {
	*gatewayHarness
	cas   *gatewaytest.FakeCAs
	probe *fakeProbe
	relay *models.Relay
}

func newAgentHarness(t *testing.T) *agentHarness {
	t.Helper()
	h := &agentHarness{gatewayHarness: newGatewayHarness(t), cas: gatewaytest.NewFakeCAs(), probe: &fakeProbe{reply: "PONG"}}
	logger := testLogger()
	orgCAs := NewOrgGatewayCAService(t.Context(), logger, &OrgGatewayCADeps{
		Tx:            pgtx.NewInMemoryRunner(OrgGatewayCAStores{OrgGatewayCAs: h.cas.OrgGateway(), Locks: gatewaytest.NoLocks{}}, h.cas.Snapshot),
		OrgGatewayCAs: h.cas.OrgGateway(), OrgCiphers: orgPrefixCiphers{},
	})
	relayCAs := newRelayCAService(t, h.fake, h.cas, anyRelayHost{})
	h.deps.Relays = h.fake.Relays()
	h.deps.OrgCAs = orgCAs
	h.deps.RelayCreds = relayCAs
	h.deps.Hosts = anyDirectHost{}
	h.deps.Connections = NewConnectionService(t.Context(), logger, &ConnectionDeps{Gateways: h.fake.Gateways(), CAs: orgCAs, Relays: relayCAs})
	h.deps.Probe = h.probe
	h.deps.OrgCiphers = orgPrefixCiphers{}

	relay, err := models.NewRelay(models.NewRelayInput{Name: "relay-1", Host: "relay.example.com", OrgID: &h.orgID}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	if h.relay, err = h.fake.Relays().Insert(t.Context(), relay); err != nil {
		t.Fatal(err)
	}
	return h
}

func (h *agentHarness) identity(orgID string) *auth.Identity {
	return &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.New(), OrgID: uuid.MustParse(orgID)}
}

func (h *agentHarness) gatewayActor(gateway *models.Gateway) *auth.Identity {
	return &auth.Identity{Actor: auth.ActorTypeGateway, ActorID: uuid.MustParse(gateway.ID()), OrgID: uuid.MustParse(gateway.OrgID()), TokenVersion: gateway.TokenVersion()}
}

func ptr(value string) *string { return &value }

func wantError(t *testing.T, err error, name, message string) {
	t.Helper()
	var appErr *errutil.Error
	if !errors.As(err, &appErr) {
		t.Fatalf("err = %v, want %s", err, name)
	}
	if appErr.Name != name || (message != "" && appErr.Message != message) {
		t.Fatalf("err = %s %q, want %s %q", appErr.Name, appErr.Message, name, message)
	}
}

func TestRegisterGateway_IdentityCreatesThenReusesGateway(t *testing.T) {
	h := newAgentHarness(t)
	actor := h.identity(h.orgID)

	first, err := h.svc.Register(t.Context(), actor, "gw-1", AgentConnect{RelayName: ptr("relay-1"), UserAgent: "cli/0.40.0"})
	if err != nil {
		t.Fatal(err)
	}
	if first.RelayHost == nil || *first.RelayHost != "relay.example.com" || first.SSH == nil || first.SSH.ClientSSHCert == "" {
		t.Fatalf("relay credentials = %+v", first)
	}
	block, _ := pem.Decode([]byte(first.Server.ServerCertificate))
	cert, err := x509.ParseCertificate(block.Bytes)
	if err != nil {
		t.Fatal(err)
	}
	if len(cert.URIs) != 1 || cert.URIs[0].String() != pki.GatewayIdentityURIPrefix+first.GatewayID {
		t.Fatalf("URI SANs = %v", cert.URIs)
	}
	if cert.Subject.CommonName != "Gateway" || cert.Subject.Organization[0] != h.orgID {
		t.Fatalf("subject = %v", cert.Subject)
	}

	second, err := h.svc.Register(t.Context(), actor, "gw-1", AgentConnect{DirectAddress: ptr("10.0.0.5:8443")})
	if err != nil {
		t.Fatal(err)
	}
	if second.GatewayID != first.GatewayID || second.SSH != nil || second.RelayHost != nil {
		t.Fatalf("second register = %+v, want the same gateway over direct only", second)
	}
	saved, _ := h.fake.Gateways().FindByID(t.Context(), first.GatewayID, pgtx.Primary)
	if rec := saved.Record(); rec.RelayID != nil || rec.DirectAddress == nil || *rec.DirectAddress != "10.0.0.5:8443" {
		t.Fatalf("stored = %+v", rec)
	}
}

func TestRegisterGateway_Rejections(t *testing.T) {
	cases := []struct {
		name    string
		setup   func(h *agentHarness)
		input   AgentConnect
		errName string
		message string
	}{
		{"missing permission", func(h *agentHarness) { h.deny(ActionCreateGateways) }, AgentConnect{RelayName: ptr("relay-1")}, "PermissionDenied", ""},
		{"unknown relay", nil, AgentConnect{RelayName: ptr("nope")}, "NotFound", "Relay nope not found"},
		{"direct on cloud", func(h *agentHarness) { h.deps.IsCloud = true }, AgentConnect{DirectAddress: ptr("10.0.0.5:8443")}, "BadRequest", "Direct gateway connections are not available on Infisical Cloud"},
		{"infrastructure host", func(h *agentHarness) { h.deps.Hosts = anyDirectHost{err: errutil.BadRequest("refused")} }, AgentConnect{DirectAddress: ptr("db:5432")}, "BadRequest", "refused"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			h := newAgentHarness(t)
			if tc.setup != nil {
				tc.setup(h)
			}
			before := h.state(t)
			_, err := h.svc.Register(t.Context(), h.identity(h.orgID), "gw-1", tc.input)
			wantError(t, err, tc.errName, tc.message)
			if after := h.state(t); !reflect.DeepEqual(before, after) {
				t.Fatalf("state changed: %v -> %v", before, after)
			}
		})
	}
}

func TestConnectGateway(t *testing.T) {
	h := newAgentHarness(t)
	gateway := h.seed(t, h.orgID, "gw-1", nil)

	_, err := h.svc.Connect(t.Context(), h.identity(h.orgID), AgentConnect{RelayName: ptr("relay-1")})
	wantError(t, err, "BadRequest", "Invalid actor type for gateway connect")

	actor := h.gatewayActor(gateway)
	_, err = h.svc.Connect(t.Context(), actor, AgentConnect{})
	wantError(t, err, "NotFound", "No connection transport associated with this gateway")

	_, err = h.svc.Connect(t.Context(), actor, AgentConnect{RelayName: ptr("relay-1")})
	wantError(t, err, "UnauthorizedError", "Gateway token has been revoked")

	version := gateway.TokenVersion()
	connected, err := h.svc.Connect(t.Context(), actor, AgentConnect{RelayName: ptr("relay-1"), DirectAddress: ptr("10.0.0.5:8443"), TokenVersion: &version})
	if err != nil {
		t.Fatal(err)
	}
	if connected.GatewayID != gateway.ID() || connected.SSH == nil || *connected.DirectAddress != "10.0.0.5:8443" {
		t.Fatalf("connected = %+v", connected)
	}
	saved, _ := h.fake.Gateways().FindByID(t.Context(), gateway.ID(), pgtx.Primary)
	if rec := saved.Record(); rec.RelayID == nil || *rec.RelayID != h.relay.ID() || rec.DirectAddress == nil {
		t.Fatalf("stored = %+v", rec)
	}

	stale := version + 1
	_, err = h.svc.Connect(t.Context(), actor, AgentConnect{RelayName: ptr("relay-1"), TokenVersion: &stale})
	wantError(t, err, "UnauthorizedError", "Gateway token has been revoked")
}

func TestGatewayHeartbeat_StoresReportAndProbes(t *testing.T) {
	h := newAgentHarness(t)
	gateway := h.seed(t, h.orgID, "gw-1", nil)
	version := gateway.TokenVersion()
	actor := h.gatewayActor(gateway)
	if _, err := h.svc.Connect(t.Context(), actor, AgentConnect{DirectAddress: ptr("10.0.0.5:8443"), TokenVersion: &version}); err != nil {
		t.Fatal(err)
	}
	h.probe.reply = `{"status":"ok","heartbeatTTL":90}`

	if err := h.svc.Heartbeat(t.Context(), actor, json.RawMessage(`{"pkcs11":true}`), "cli/0.40.0"); err != nil {
		t.Fatal(err)
	}
	saved, _ := h.fake.Gateways().FindByID(t.Context(), gateway.ID(), pgtx.Primary)
	rec := saved.Record()
	if string(rec.Capabilities) != `{"pkcs11":true}` || rec.CLIVersion == nil || *rec.CLIVersion != "0.40.0" {
		t.Fatalf("report = %s %v", rec.Capabilities, rec.CLIVersion)
	}
	if rec.DirectHeartbeat == nil || rec.HeartbeatTTL == nil || *rec.HeartbeatTTL != 90 {
		t.Fatalf("probe = %v %v", rec.DirectHeartbeat, rec.HeartbeatTTL)
	}
	if len(h.probe.seen) != 1 || h.probe.seen[0].DirectAddress != "10.0.0.5:8443" || h.probe.seen[0].Relay != nil {
		t.Fatalf("probed = %+v", h.probe.seen)
	}

	h.probe.err = errutil.BadRequest("connect ECONNREFUSED")
	err := h.svc.Heartbeat(t.Context(), actor, nil, "")
	wantError(t, err, "BadRequest", "connect ECONNREFUSED")
	saved, _ = h.fake.Gateways().FindByID(t.Context(), gateway.ID(), pgtx.Primary)
	if rec := saved.Record(); string(rec.Capabilities) != "{}" || *rec.HeartbeatTTL != 0 {
		t.Fatalf("after failed probe = %s %v", rec.Capabilities, *rec.HeartbeatTTL)
	}
}

func TestGatewayHeartbeat_IdentityNeedsPermissionAndGateway(t *testing.T) {
	h := newAgentHarness(t)
	actor := h.identity(h.orgID)
	err := h.svc.Heartbeat(t.Context(), actor, nil, "")
	wantError(t, err, "NotFound", "Gateway for identity "+actor.ActorID.String()+" not found.")

	h.deny(ActionCreateGateways)
	err = h.svc.Heartbeat(t.Context(), actor, nil, "")
	wantError(t, err, "PermissionDenied", "")
}

func TestTriggerGatewayHeartbeat(t *testing.T) {
	h := newAgentHarness(t)
	other := h.seed(t, h.otherOrgID, "gw-other", nil)
	err := h.svc.TriggerHeartbeat(t.Context(), h.identity(h.orgID), other.ID())
	wantError(t, err, "NotFound", "Gateway "+other.ID()+" not found")

	gateway := h.seed(t, h.orgID, "gw-1", nil)
	err = h.svc.TriggerHeartbeat(t.Context(), h.identity(h.orgID), gateway.ID())
	wantError(t, err, "BadRequest", "Gateway "+gateway.ID()+" has no configured connection transport")

	h.deny(ActionListGateways)
	h.calls = nil
	err = h.svc.TriggerHeartbeat(t.Context(), h.identity(h.orgID), gateway.ID())
	wantError(t, err, "PermissionDenied", "")
}

func TestGatewayPamSessionKey_CreatedOnceThenReused(t *testing.T) {
	h := newAgentHarness(t)
	gateway := h.seed(t, h.orgID, "gw-1", nil)
	actor := h.gatewayActor(gateway)

	first, err := h.svc.PamSessionKey(t.Context(), actor)
	if err != nil {
		t.Fatal(err)
	}
	if len(first) != 32 {
		t.Fatalf("key length = %d", len(first))
	}
	saved, _ := h.fake.Gateways().FindByID(t.Context(), gateway.ID(), pgtx.Primary)
	if stored := string(saved.Record().EncryptedPamSessionKey); !strings.HasPrefix(stored, "org:"+h.orgID+":") {
		t.Fatalf("stored key is not encrypted with the org key: %q", stored)
	}
	second, err := h.svc.PamSessionKey(t.Context(), actor)
	if err != nil {
		t.Fatal(err)
	}
	if string(first) != string(second) {
		t.Fatal("second call made a new key")
	}

	identityID := uuid.NewString()
	h.seed(t, h.orgID, "gw-2", &identityID)
	h.deny(ActionCreateGateways)
	_, err = h.svc.PamSessionKey(t.Context(), &auth.Identity{Actor: auth.ActorTypeIdentity, ActorID: uuid.MustParse(identityID), OrgID: uuid.MustParse(h.orgID)})
	wantError(t, err, "PermissionDenied", "")
}
