package service

import (
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
)

type readHarness struct {
	fake  *gatewaytest.Fake
	orgID string
	other string
	svc   *ReadService
}

func newReadHarness(t *testing.T) *readHarness {
	t.Helper()
	fake := gatewaytest.NewFake()
	h := &readHarness{fake: fake, orgID: fake.AddOrg("acme", ""), other: fake.AddOrg("other", "")}
	h.svc = NewReadService(t.Context(), testLogger(), &ReadDeps{Gateways: fake.Gateways(), Pools: fake.Pools(), Relays: fake.Relays()})
	return h
}

func (h *readHarness) gateway(t *testing.T, orgID, name string) *models.Gateway {
	t.Helper()
	gateway, err := models.NewGateway(models.NewGatewayInput{OrgID: orgID, Name: name}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	saved, err := h.fake.Gateways().Insert(t.Context(), gateway)
	if err != nil {
		t.Fatal(err)
	}
	return saved
}

func TestRead_FindGateway(t *testing.T) {
	h := newReadHarness(t)
	gateway := h.gateway(t, h.orgID, "gw")

	found, err := h.svc.FindGateway(t.Context(), gateway.ID(), "")
	if err != nil || found == nil || found.Name() != "gw" {
		t.Fatalf("any org: %v %v", found, err)
	}
	if found, err := h.svc.FindGateway(t.Context(), gateway.ID(), h.other); err != nil || found != nil {
		t.Fatalf("another org's gateway: %v %v", found, err)
	}
}

func TestRead_GetGateway(t *testing.T) {
	h := newReadHarness(t)
	gateway := h.gateway(t, h.orgID, "gw")

	found, err := h.svc.GetGateway(t.Context(), gateway.ID())
	if err != nil || found.OrgName != "acme" {
		t.Fatalf("got %+v %v", found, err)
	}
	missing := uuid.NewString()
	_, err = h.svc.GetGateway(t.Context(), missing)
	assertRefused(t, err, 404, "NotFound", "Gateway "+missing+" not found")
}

func TestRead_ListGateways(t *testing.T) {
	h := newReadHarness(t)
	mine := h.gateway(t, h.orgID, "mine")
	theirs := h.gateway(t, h.other, "theirs")
	ids := []string{mine.ID(), theirs.ID(), uuid.NewString()}

	gateways, err := h.svc.ListGateways(t.Context(), h.orgID, ids)
	if err != nil || len(gateways) != 1 || gateways[0].ID() != mine.ID() {
		t.Fatalf("got %v %v", gateways, err)
	}
	names, err := h.svc.ListGatewayNamesForAlert(t.Context(), h.orgID, ids)
	if err != nil || len(names) != 1 || names[0] != (GatewayName{ID: mine.ID(), Name: "mine"}) {
		t.Fatalf("names = %v %v", names, err)
	}
	if none, err := h.svc.ListGatewayNamesForAlert(t.Context(), h.orgID, nil); err != nil || len(none) != 0 {
		t.Fatalf("no ids: %v %v", none, err)
	}
}

func TestRead_FindPool(t *testing.T) {
	h := newReadHarness(t)
	pool, err := models.NewPool(h.orgID, "pool", time.Now())
	if err != nil {
		t.Fatal(err)
	}
	saved, err := h.fake.Pools().Insert(t.Context(), pool)
	if err != nil {
		t.Fatal(err)
	}

	if found, err := h.svc.FindPool(t.Context(), saved.ID(), ""); err != nil || found == nil {
		t.Fatalf("any org: %v %v", found, err)
	}
	if found, err := h.svc.FindPool(t.Context(), saved.ID(), h.other); err != nil || found != nil {
		t.Fatalf("another org's pool: %v %v", found, err)
	}
}

func TestRead_FindGatewayForToken(t *testing.T) {
	h := newReadHarness(t)
	gateway := h.gateway(t, h.orgID, "gw")

	subject, err := h.svc.FindGatewayForToken(t.Context(), gateway.ID())
	if err != nil || subject == nil || *subject.OrgID != h.orgID || subject.TokenVersion != gateway.TokenVersion() {
		t.Fatalf("got %+v %v", subject, err)
	}
	if gone, err := h.svc.FindGatewayForToken(t.Context(), uuid.NewString()); err != nil || gone != nil {
		t.Fatalf("gone gateway: %+v %v", gone, err)
	}
}

func TestRead_FindRelayForToken(t *testing.T) {
	h := newReadHarness(t)
	relay, err := models.NewRelay(models.NewRelayInput{Name: "instance", Host: "relay.example.com"}, time.Now())
	if err != nil {
		t.Fatal(err)
	}
	saved, err := h.fake.Relays().Insert(t.Context(), relay)
	if err != nil {
		t.Fatal(err)
	}

	subject, err := h.svc.FindRelayForToken(t.Context(), saved.ID())
	if err != nil || subject == nil || subject.OrgID != nil {
		t.Fatalf("an instance relay has no org: %+v %v", subject, err)
	}
	if gone, err := h.svc.FindRelayForToken(t.Context(), uuid.NewString()); err != nil || gone != nil {
		t.Fatalf("gone relay: %+v %v", gone, err)
	}
}

func TestRead_UsageByRootOrg(t *testing.T) {
	h := newReadHarness(t)
	sub := h.fake.AddOrg("sub", h.orgID)
	reportedAt := time.Now()
	reporting := func(orgID, name string, cliVersion *string) {
		record := h.gateway(t, orgID, name).Record()
		record.ID = uuid.NewString()
		record.Name = name + "-reporting"
		record.CLIVersion, record.CLIVersionReportedAt = cliVersion, &reportedAt
		if _, err := h.fake.Gateways().Insert(t.Context(), models.RestoreGateway(record)); err != nil {
			t.Fatal(err)
		}
	}
	version := func(v string) *string { return &v }
	reporting(h.orgID, "a", version("0.43.131"))
	reporting(sub, "b", version("0.43.9"))
	reporting(sub, "c", version("devel"))

	usage, err := h.svc.UsageByRootOrg(t.Context())
	if err != nil || len(usage) != 1 {
		t.Fatalf("got %+v %v", usage, err)
	}
	got := usage[0]
	if got.RootOrgID != h.orgID || got.Gateways != 6 || got.GatewaysWithUnknownCLIVersion != 3 ||
		*got.OldestCLIVersion != "0.43.9" || *got.NewestCLIVersion != "0.43.131" {
		t.Fatalf("usage = %+v", got)
	}
}
