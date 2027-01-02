package service_test

import (
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"slices"
	"testing"
	"time"

	"github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/domain/platform/telemetry/service"
)

type usageState struct{ items map[string]string }

func (s *usageState) GetItem(_ context.Context, key string) (string, error) { return s.items[key], nil }
func (s *usageState) GetItemPrimary(_ context.Context, key string) (string, error) {
	return s.items[key], nil
}
func (s *usageState) SetItem(_ context.Context, key, value string) error {
	s.items[key] = value
	return nil
}
func (s *usageState) DeleteItem(_ context.Context, key string) (int64, error) {
	delete(s.items, key)
	return 1, nil
}

func (s *usageState) reportedOrgs(t *testing.T, key string) []string {
	t.Helper()
	var ids []string
	if err := json.Unmarshal([]byte(s.items[key]), &ids); err != nil {
		t.Fatalf("reported orgs %q: %v", s.items[key], err)
	}
	slices.Sort(ids)
	return ids
}

// groupUploads records the group properties each accepted upload carried, and refuses when told to.
type groupUploads struct {
	sent   map[string]map[string]any
	refuse error
}

type groupBatch struct {
	uploads *groupUploads
	pending map[string]map[string]any
}

func (u *groupUploads) NewRangeBatch() service.RangeBatch {
	return &groupBatch{uploads: u, pending: map[string]map[string]any{}}
}
func (b *groupBatch) Capture(service.RangeEvent) {}
func (b *groupBatch) GroupIdentify(_, groupKey, _ string, properties map[string]any) {
	b.pending[groupKey] = properties
}
func (b *groupBatch) Send(context.Context) error {
	if b.uploads.refuse != nil {
		return b.uploads.refuse
	}
	for key, properties := range b.pending {
		b.uploads.sent[key] = properties
	}
	return nil
}

type fixedUsage struct {
	stats    *models.InstanceStats
	pki      []service.PKIOrgUsage
	pam      []service.PAMOrgUsage
	gateways []service.GatewayOrgUsage
}

func (u *fixedUsage) InstanceStats(context.Context) (*models.InstanceStats, error) {
	return u.stats, nil
}
func (u *fixedUsage) PKIUsageByRootOrg(context.Context) ([]service.PKIOrgUsage, error) {
	return u.pki, nil
}
func (u *fixedUsage) PAMUsageByRootOrg(context.Context) ([]service.PAMOrgUsage, error) {
	return u.pam, nil
}
func (u *fixedUsage) CountPAMMembers(_ context.Context, rootOrgID string) (int, int, error) {
	return len(rootOrgID), 1, nil
}
func (u *fixedUsage) GatewayUsageByRootOrg(context.Context) ([]service.GatewayOrgUsage, error) {
	return u.gateways, nil
}

type usageHarness struct {
	svc       *service.Service
	publisher *fakePublisher
	uploads   *groupUploads
	state     *usageState
	usage     *fixedUsage
}

func newUsage(cfg service.Config) *usageHarness {
	h := &usageHarness{
		publisher: &fakePublisher{}, uploads: &groupUploads{sent: map[string]map[string]any{}},
		state: &usageState{items: map[string]string{}}, usage: &fixedUsage{},
	}
	redis := newFakeRedis(time.Now())
	h.svc = service.New(context.Background(), slog.New(slog.DiscardHandler), &service.Deps{
		Publisher: h.publisher, RangePublisher: h.uploads, Streams: redis, RangeState: redis,
		KeyStore: &fakeKeyStore{counters: map[string]int64{}, markers: map[string]bool{}},
		Orgs:     fakeOrgs{}, Instance: fakeInstance{"self-hosted"}, Config: cfg,
		UsageState: h.state, InstanceStats: h.usage, PKIUsage: h.usage, PAMUsage: h.usage, GatewayUsage: h.usage,
	})
	return h
}

func TestReportInstanceStats_SendsCountsAndResetsSecretCounters(t *testing.T) {
	h := newUsage(service.Config{PlatformVersion: "v0.150.0"})
	h.state.items["telemetry-secret-processed"] = "40"
	h.state.items["telemetry-secret-operations"] = "7"
	h.usage.stats = &models.InstanceStats{
		Counts:        map[string]int{"users": 3},
		Breakdowns:    map[string]map[string]int{"projectTypeBreakdown": {"kms": 1}},
		Organizations: []models.OrgInstanceStats{{OrgID: "o1", Name: "Acme", Users: 3, Projects: 1}},
	}

	if err := h.svc.ReportInstanceStats(t.Context()); err != nil {
		t.Fatalf("ReportInstanceStats: %v", err)
	}

	if len(h.publisher.captures) != 1 {
		t.Fatalf("captures = %d, want 1", len(h.publisher.captures))
	}
	event := h.publisher.captures[0]
	if event.event != "Self Hosted Instance Stats" || event.distinctID != "instance-1" {
		t.Errorf("event = %q by %q", event.event, event.distinctID)
	}
	for property, want := range map[string]any{
		"users": 3, "organizations": 1, "numberOfSecretProcessed": int64(40), "numberOfSecretOperationsMade": int64(7),
		"infisicalVersion": "v0.150.0",
	} {
		if event.properties[property] != want {
			t.Errorf("%s = %v, want %v", property, event.properties[property], want)
		}
	}
	if len(h.state.items) != 0 {
		t.Errorf("secret counters not reset: %v", h.state.items)
	}
}

func TestReportInstanceStats_CloudSendsNothingAndKeepsCounters(t *testing.T) {
	h := newUsage(service.Config{IsCloud: true})
	h.state.items["telemetry-secret-processed"] = "40"

	if err := h.svc.ReportInstanceStats(t.Context()); err != nil {
		t.Fatalf("ReportInstanceStats: %v", err)
	}
	if len(h.publisher.captures) != 0 || h.state.items["telemetry-secret-processed"] != "40" {
		t.Errorf("captures = %d, counters = %v; want nothing sent and counters kept", len(h.publisher.captures), h.state.items)
	}
}

func TestReportPKIOrgUsage_WritesCountsOnEachRootOrg(t *testing.T) {
	h := newUsage(service.Config{})
	h.usage.pki = []service.PKIOrgUsage{{RootOrgID: "o1", CAs: 4, InternalCAs: 3, ActiveCertificates: 20, WildcardCertificates: 2}}

	if err := h.svc.ReportPKIOrgUsage(t.Context()); err != nil {
		t.Fatalf("ReportPKIOrgUsage: %v", err)
	}
	got := h.uploads.sent["o1"]
	for property, want := range map[string]int{"pki_cas": 4, "pki_internal_cas": 3, "pki_active_certificates": 20, "pki_wildcard_certificates": 2} {
		if got[property] != want {
			t.Errorf("%s = %v, want %d", property, got[property], want)
		}
	}
	if _, stamped := got["pki_usage_counted_at"].(string); !stamped {
		t.Errorf("pki_usage_counted_at = %v", got["pki_usage_counted_at"])
	}
}

func TestReportPAMOrgUsage_ZeroesAnOrgThatStoppedUsingPAM(t *testing.T) {
	const key = "telemetry-pam-org-usage-reported-orgs"
	h := newUsage(service.Config{IsCloud: true})
	h.state.items[key] = `["gone","kept"]`
	h.usage.pam = []service.PAMOrgUsage{
		{RootOrgID: "kept", Accounts: 5, AccountsByType: map[string]int{"aws-iam": 2, "ssh": 3}, RotatingAccounts: 1},
		{RootOrgID: "new", Accounts: 1, AccountsByType: map[string]int{"ssh": 1}},
	}

	if err := h.svc.ReportPAMOrgUsage(t.Context()); err != nil {
		t.Fatalf("ReportPAMOrgUsage: %v", err)
	}

	kept := h.uploads.sent["kept"]
	for property, want := range map[string]int{
		"pam_accounts": 5, "pam_accounts_aws_iam": 2, "pam_accounts_ssh": 3, "pam_accounts_postgres": 0,
		"pam_accounts_rotating": 1, "pam_member_users": 4, "pam_member_identities": 1,
	} {
		if kept[property] != want {
			t.Errorf("kept %s = %v, want %d", property, kept[property], want)
		}
	}
	gone := h.uploads.sent["gone"]
	if gone["pam_accounts"] != 0 || gone["pam_accounts_ssh"] != 0 || gone["pam_member_users"] != 0 {
		t.Errorf("gone org was not zeroed: %v", gone)
	}
	if got := h.state.reportedOrgs(t, key); !slices.Equal(got, []string{"kept", "new"}) {
		t.Errorf("reported orgs = %v, want [kept new]", got)
	}
}

func TestReportPAMOrgUsage_RefusedUploadKeepsEveryOrgForTheNextRun(t *testing.T) {
	const key = "telemetry-pam-org-usage-reported-orgs"
	h := newUsage(service.Config{IsCloud: true})
	h.state.items[key] = `["gone"]`
	h.usage.pam = []service.PAMOrgUsage{{RootOrgID: "new", Accounts: 1}}
	h.uploads.refuse = errors.New("posthog refused")

	if err := h.svc.ReportPAMOrgUsage(t.Context()); err == nil {
		t.Fatal("ReportPAMOrgUsage succeeded, want the refusal")
	}
	if got := h.state.reportedOrgs(t, key); !slices.Equal(got, []string{"gone", "new"}) {
		t.Errorf("reported orgs = %v, want [gone new]", got)
	}
	if len(h.uploads.sent) != 0 {
		t.Errorf("sent = %v, want nothing", h.uploads.sent)
	}
}

func TestReportGatewayOrgUsage_ReportsCountsAndVersions(t *testing.T) {
	const key = "telemetry-gateway-org-usage-reported-orgs"
	h := newUsage(service.Config{IsCloud: true})
	h.state.items[key] = `["gone"]`
	oldest, newest := "0.43.9", "0.43.131"
	h.usage.gateways = []service.GatewayOrgUsage{{RootOrgID: "o1", Gateways: 3, ReachableGateways: 2, RelayOnlyGateways: 3, OldestCLIVersion: &oldest, NewestCLIVersion: &newest}}

	if err := h.svc.ReportGatewayOrgUsage(t.Context()); err != nil {
		t.Fatalf("ReportGatewayOrgUsage: %v", err)
	}
	got := h.uploads.sent["o1"]
	if got["gateways"] != 3 || got["gateways_reachable"] != 2 || got["gateways_relay_only"] != 3 || got["gateway_cli_version_oldest"] != &oldest {
		t.Errorf("o1 = %v", got)
	}
	gone := h.uploads.sent["gone"]
	if gone["gateways"] != 0 || gone["gateway_cli_version_newest"] != (*string)(nil) {
		t.Errorf("gone org was not zeroed: %v", gone)
	}
	if got := h.state.reportedOrgs(t, key); !slices.Equal(got, []string{"o1"}) {
		t.Errorf("reported orgs = %v, want [o1]", got)
	}
}

func TestOrgUsageReports_SelfHostedSendsNoPAMOrGatewayUsage(t *testing.T) {
	h := newUsage(service.Config{})
	h.usage.pam = []service.PAMOrgUsage{{RootOrgID: "o1", Accounts: 1}}
	h.usage.gateways = []service.GatewayOrgUsage{{RootOrgID: "o1", Gateways: 1}}

	if err := errors.Join(h.svc.ReportPAMOrgUsage(t.Context()), h.svc.ReportGatewayOrgUsage(t.Context())); err != nil {
		t.Fatalf("reports: %v", err)
	}
	if len(h.uploads.sent) != 0 || len(h.state.items) != 0 {
		t.Errorf("sent = %v, state = %v; want nothing", h.uploads.sent, h.state.items)
	}
}
