package service_test

import (
	"context"
	"log/slog"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/telemetry/models"
	"github.com/infisical/api/internal/domain/platform/telemetry/service"
	"github.com/infisical/api/internal/platform/auth"
)

type captured struct {
	event, distinctID string
	properties        map[string]any
	groups            map[string]string
}

type fakePublisher struct {
	captures   []captured
	identifies []captured
	persons    []captured
}

func (p *fakePublisher) Identify(distinctID string, properties map[string]any) {
	p.persons = append(p.persons, captured{"$identify", distinctID, properties, nil})
}

func (p *fakePublisher) Capture(event, distinctID string, properties map[string]any, groups map[string]string) {
	p.captures = append(p.captures, captured{event, distinctID, properties, groups})
}

func (p *fakePublisher) GroupIdentify(_, groupKey, distinctID string, properties map[string]any) {
	p.identifies = append(p.identifies, captured{groupKey, distinctID, properties, nil})
}

type fakeOrgs struct{}

func (fakeOrgs) OrgProfile(context.Context, string) service.OrgProfile {
	created := time.Date(2026, 1, 2, 3, 4, 5, 0, time.UTC)
	plan, seats, scanning := "pro", 7, true
	return service.OrgProfile{Name: "Acme", CreatedAt: &created, Plan: &plan, SeatCount: &seats, HasSecretScanning: &scanning, VerifiedDomain: "acme.test"}
}

type fakeInstance struct{ instanceType string }

func (i fakeInstance) InstanceType() string                    { return i.instanceType }
func (fakeInstance) InstanceID(context.Context) (string, bool) { return "instance-1", true }

// fakeKeyStore holds counters and NX markers; expiry is not simulated.
type fakeKeyStore struct {
	counters map[string]int64
	markers  map[string]bool
	err      error
}

func (k *fakeKeyStore) IncrementBy(_ context.Context, key string, value int64) (int64, error) {
	k.counters[key] += value
	return k.counters[key], nil
}

func (k *fakeKeyStore) SetItemWithExpiryNX(_ context.Context, key string, _ time.Duration, _ string) (bool, error) {
	if k.err != nil {
		return false, k.err
	}
	if k.markers[key] {
		return false, nil
	}
	k.markers[key] = true
	return true, nil
}

func newService(publisher service.Publisher, cfg service.Config, instanceType string) (*service.Service, *fakeKeyStore) {
	store := &fakeKeyStore{counters: map[string]int64{}, markers: map[string]bool{}}
	deps := &service.Deps{KeyStore: store, Orgs: fakeOrgs{}, Instance: fakeInstance{instanceType}, Config: cfg}
	if publisher != nil {
		deps.Publisher = publisher
		redis := newFakeRedis(time.Now())
		deps.RangePublisher, deps.Streams, deps.RangeState = &fakeRanges{}, redis, redis
	}
	return service.New(context.Background(), slog.New(slog.DiscardHandler), deps), store
}

func TestSend_CapturesWithOrgGroupAndIdentifiesOncePerHour(t *testing.T) {
	publisher := &fakePublisher{}
	svc, _ := newService(publisher, service.Config{IsCloud: true, Region: "eu"}, "cloud")
	event := service.Event{
		Name: models.EventBillingPlanUpgraded, DistinctID: "ada@example.com", OrganizationID: "org-1",
		Properties: map[string]any{"productId": "pki"}, Channel: "web",
	}
	svc.Send(context.Background(), event)
	svc.Send(context.Background(), event)

	if len(publisher.captures) != 2 || len(publisher.identifies) != 1 {
		t.Fatalf("captures %d, identifies %d", len(publisher.captures), len(publisher.identifies))
	}
	capture := publisher.captures[0]
	if capture.event != "Billing Plan Upgraded" || capture.groups["organization"] != "org-1" || capture.properties["channel"] != "web" {
		t.Fatalf("capture = %+v", capture)
	}
	if _, has := capture.properties["instanceId"]; has {
		t.Fatal("cloud events carry no instance id")
	}
	if len(event.Properties) != 1 {
		t.Fatalf("Send changed the caller's properties: %v", event.Properties)
	}
	want := map[string]any{
		"name": "Acme", "is_cloud": true, "instance_type": "cloud", "deployment_type": "eu-cloud", "region": "eu",
		"created_at": "2026-01-02T03:04:05.000Z", "plan": "pro", "seat_count": 7, "has_secret_scanning": true, "domain": "acme.test",
	}
	got := publisher.identifies[0].properties
	if len(got) != len(want) {
		t.Fatalf("group properties = %v", got)
	}
	for key, value := range want {
		if got[key] != value {
			t.Errorf("group %s = %v, want %v", key, got[key], value)
		}
	}
}

func TestSend_AnonymousSkipsIdentifyAndPersonProfile(t *testing.T) {
	publisher := &fakePublisher{}
	svc, _ := newService(publisher, service.Config{}, "self-hosted")
	svc.Send(context.Background(), service.Event{Name: models.EventProjectCreated, DistinctID: "anonymous-x", OrganizationID: "org-1", Anonymous: true})

	if len(publisher.identifies) != 0 || len(publisher.captures) != 1 {
		t.Fatalf("identifies %d, captures %d", len(publisher.identifies), len(publisher.captures))
	}
	properties := publisher.captures[0].properties
	if properties["$process_person_profile"] != false || properties["instanceId"] != "instance-1" {
		t.Fatalf("properties = %v", properties)
	}
}

func TestSend_DedupSendsOncePerWindow(t *testing.T) {
	publisher := &fakePublisher{}
	svc, _ := newService(publisher, service.Config{IsCloud: true}, "cloud")
	event := service.Event{Name: models.EventProjectCreated, DistinctID: "ada", Dedup: &service.Dedup{Key: "viewed:ada", TTL: time.Hour}}
	svc.Send(context.Background(), event)
	svc.Send(context.Background(), event)
	if len(publisher.captures) != 1 {
		t.Fatalf("captures = %d, want 1", len(publisher.captures))
	}
}

func TestSend_SelfHostedCountsSecrets(t *testing.T) {
	publisher := &fakePublisher{}
	svc, store := newService(publisher, service.Config{}, "self-hosted")
	svc.Send(context.Background(), service.Event{Name: models.EventSecretCreated, DistinctID: "ada", Properties: map[string]any{"numberOfSecrets": 3}})
	svc.Send(context.Background(), service.Event{Name: models.EventSecretPulled, DistinctID: "ada", Properties: map[string]any{"numberOfSecrets": 2}})

	if processed, operations := store.counters["telemetry-secret-processed"], store.counters["telemetry-secret-operations"]; processed != 5 || operations != 2 {
		t.Fatalf("processed %d, operations %d", processed, operations)
	}
	// "secrets pulled" is an aggregated event: counted, but not captured one by one.
	if len(publisher.captures) != 1 {
		t.Fatalf("captures = %d", len(publisher.captures))
	}
}

func TestSend_DisabledTouchesNothing(t *testing.T) {
	svc, store := newService(nil, service.Config{}, "self-hosted")
	svc.Send(context.Background(), service.Event{
		Name: models.EventSecretCreated, DistinctID: "ada", OrganizationID: "org-1",
		Properties: map[string]any{"numberOfSecrets": 3}, Dedup: &service.Dedup{Key: "k", TTL: time.Hour},
	})
	if len(store.counters) != 0 || len(store.markers) != 0 {
		t.Fatalf("the key store was written with telemetry disabled: %v %v", store.counters, store.markers)
	}
}

func TestDistinctID(t *testing.T) {
	identity := uuid.New()
	cases := map[string]*auth.Identity{
		"ada@example.com":               {Actor: auth.ActorTypeUser, Email: "ada@example.com"},
		"identity-" + identity.String(): {Actor: auth.ActorTypeIdentity, ActorID: identity},
		"unknown-auth-data":             {Actor: auth.ActorTypeUser},
	}
	for want, actor := range cases {
		if got := service.DistinctID(actor); got != want {
			t.Errorf("DistinctID = %q, want %q", got, want)
		}
	}
}
