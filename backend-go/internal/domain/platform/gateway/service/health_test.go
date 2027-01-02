package service

import (
	"context"
	"errors"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/gateway/models"
	gatewaytest "github.com/infisical/api/internal/domain/platform/gateway/testing"
	"github.com/infisical/api/internal/platform/mail"
	"github.com/infisical/api/internal/platform/pg/pgtx"
)

type recordedEvents struct {
	events []GatewayOfflineEventData
	fail   bool
}

func (r *recordedEvents) EmitGatewayOffline(_ context.Context, _ *pgtx.Tx, event GatewayOfflineEventData) error {
	if r.fail {
		return errors.New("outbox down")
	}
	r.events = append(r.events, event)
	return nil
}

type fixedAdmins map[string][]string

func (a fixedAdmins) ListNotifiableAdminUserIDs(_ context.Context, orgID string) ([]string, error) {
	return a[orgID], nil
}

type fixedServerAdmins []string

func (a fixedServerAdmins) ListServerAdminEmails(context.Context) ([]string, error) { return a, nil }

type recordedNotifier struct{ sent []HealthNotification }

func (r *recordedNotifier) NotifyUsers(_ context.Context, n []HealthNotification) error {
	r.sent = append(r.sent, n...)
	return nil
}

type recordedMailer struct{ sent []mail.Message }

func (m *recordedMailer) SendMail(_ context.Context, message mail.Message) (mail.Result, error) {
	m.sent = append(m.sent, message)
	return mail.Result{}, nil
}
func (m *recordedMailer) Verify(context.Context) bool { return true }

type healthHarness struct {
	fake     *gatewaytest.Fake
	events   *recordedEvents
	notifier *recordedNotifier
	mailer   *recordedMailer
	svc      *HealthService
	orgID    string
}

func newHealthHarness(t *testing.T, admins fixedAdmins) *healthHarness {
	t.Helper()
	fake := gatewaytest.NewFake()
	h := &healthHarness{fake: fake, events: &recordedEvents{}, notifier: &recordedNotifier{}, mailer: &recordedMailer{}, orgID: fake.AddOrg("acme", "")}
	if admins == nil {
		admins = fixedAdmins{h.orgID: {"admin-1"}}
	}
	h.svc = NewHealthService(t.Context(), testLogger(), &HealthDeps{
		Gateways: fake.Gateways(), Relays: fake.Relays(),
		Tx:     pgtx.NewInMemoryRunner(GatewayStores{Gateways: fake.Gateways()}, fake.Snapshot),
		Events: h.events, Admins: admins, ServerAdmins: fixedServerAdmins{"root@example.com"},
		Notifier: h.notifier, Mailer: h.mailer,
	})
	return h
}

func (h *healthHarness) offlineGateway(t *testing.T, name string) string {
	t.Helper()
	seen := time.Now().Add(-time.Hour)
	address, ttl := "10.0.0.1:8443", 60
	rec := models.GatewayRecord{ID: uuid.NewString(), OrgID: h.orgID, Name: name, DirectAddress: &address, DirectHeartbeat: &seen, HeartbeatTTL: &ttl, CreatedAt: seen, UpdatedAt: seen}
	if _, err := h.fake.Gateways().Insert(t.Context(), models.RestoreGateway(rec)); err != nil {
		t.Fatal(err)
	}
	return rec.ID
}

func (h *healthHarness) staleRelay(t *testing.T, name string, orgID *string) {
	t.Helper()
	beat := time.Now().Add(-2 * time.Hour)
	rec := models.RelayRecord{ID: uuid.NewString(), OrgID: orgID, Name: name, Host: "relay.example.com", Heartbeat: &beat, CreatedAt: beat, UpdatedAt: beat}
	if _, err := h.fake.Relays().Insert(t.Context(), models.RestoreRelay(rec)); err != nil {
		t.Fatal(err)
	}
}

func TestNotifyOfflineGateways_ClaimsEmitsAndAlertsOnce(t *testing.T) {
	h := newHealthHarness(t, nil)
	var ids []string
	for i := range 12 {
		ids = append(ids, h.offlineGateway(t, "gw-"+string(rune('a'+i))))
	}
	if err := h.svc.NotifyOfflineGateways(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(h.events.events) != 2 || len(h.events.events[0].TargetIDs) != 10 || len(h.events.events[1].TargetIDs) != 2 {
		t.Fatalf("want events of 10 then 2 gateways, got %+v", h.events.events)
	}
	event := h.events.events[0]
	if event.OrgID != h.orgID || event.ResourceType != "networking.gateway" || event.ProjectID != nil || !strings.HasSuffix(event.Gateways[0].LastSeenAt, "Z") {
		t.Fatalf("event = %+v", event)
	}
	if len(h.notifier.sent) != 1 || h.notifier.sent[0].Kind != HealthAlertGateway || h.notifier.sent[0].Link != "/organizations/"+h.orgID+"/networking" ||
		!strings.HasPrefix(h.notifier.sent[0].Body, "The following gateway(s) in your organization may be offline or unreachable: \"gw-") {
		t.Fatalf("notifications = %+v", h.notifier.sent)
	}

	if err := h.svc.NotifyOfflineGateways(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(h.events.events) != 2 || len(h.notifier.sent) != 1 {
		t.Fatal("a claimed gateway must not be alerted twice in one outage")
	}
}

func TestNotifyOfflineGateways_FailedEmitLeavesGatewaysUnclaimed(t *testing.T) {
	h := newHealthHarness(t, nil)
	h.offlineGateway(t, "gw")
	h.events.fail = true
	if err := h.svc.NotifyOfflineGateways(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(h.notifier.sent) != 0 {
		t.Fatal("no alert may go out without its event")
	}
	h.events.fail = false
	if err := h.svc.NotifyOfflineGateways(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(h.events.events) != 1 {
		t.Fatal("the failed claim must be retried on the next run")
	}
}

func TestNotifyStaleRelays(t *testing.T) {
	h := newHealthHarness(t, fixedAdmins{})
	orgID := h.orgID
	h.staleRelay(t, "shared", nil)
	h.staleRelay(t, "org-relay", &orgID)
	if err := h.svc.NotifyStaleRelays(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(h.mailer.sent) != 1 || h.mailer.sent[0].Template != mail.TemplateHealthAlert || h.mailer.sent[0].SubjectLine != "Relay Health Alert" {
		t.Fatalf("mail = %+v", h.mailer.sent)
	}
	stale, _ := h.fake.Relays().ListHeartbeatStale(t.Context())
	if len(stale) != 1 || stale[0].Name() != "org-relay" {
		t.Fatalf("only the instance relay may be stamped while the org has no admin, stale = %d", len(stale))
	}

	h.svc.deps.Admins = fixedAdmins{orgID: {"admin-1"}}
	if err := h.svc.NotifyStaleRelays(t.Context()); err != nil {
		t.Fatal(err)
	}
	if len(h.notifier.sent) != 1 || h.notifier.sent[0].Kind != HealthAlertRelay || h.notifier.sent[0].Title != "Relay Health Alert" {
		t.Fatalf("notifications = %+v", h.notifier.sent)
	}
	if stale, _ := h.fake.Relays().ListHeartbeatStale(t.Context()); len(stale) != 0 {
		t.Fatal("notified relays must be stamped")
	}
}
