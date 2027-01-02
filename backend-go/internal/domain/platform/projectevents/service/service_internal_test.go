package service

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"

	"github.com/infisical/api/internal/domain/platform/projectevents/models"
	"github.com/infisical/api/internal/platform/auth"
	"github.com/infisical/api/internal/platform/errutil"
	"github.com/infisical/api/internal/platform/eventbus"
)

const projectID = "project-1"

// fakePermission allows the listed "event|environment" pairs on every path under its prefix.
type fakePermission struct {
	allowed    map[string]bool
	pathPrefix string
}

func (p fakePermission) CanSubscribe(event models.Event, environment, secretPath string) bool {
	return p.allowed[string(event)+"|"+environment] && strings.HasPrefix(secretPath, p.pathPrefix)
}

func allow(pairs ...string) fakePermission {
	allowed := make(map[string]bool)
	for _, pair := range pairs {
		allowed[pair] = true
	}
	return fakePermission{allowed: allowed, pathPrefix: "/"}
}

type fakePermissions struct {
	mu         sync.Mutex
	permission Permission
	err        error
}

func (f *fakePermissions) ProjectPermission(context.Context, *auth.Identity, string) (Permission, error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	return f.permission, f.err
}

func (f *fakePermissions) set(permission Permission, err error) {
	f.mu.Lock()
	defer f.mu.Unlock()
	f.permission, f.err = permission, err
}

type fakePlans struct{ allowed bool }

func (f fakePlans) HasEventSubscriptions(context.Context, string) (bool, error) {
	return f.allowed, nil
}

type fakeEnvironments struct{ slugs []string }

func (f fakeEnvironments) ProjectEnvironmentSlugs(context.Context, string) ([]string, error) {
	return f.slugs, nil
}

// fakeBus delivers to local subscribers only.
type fakeBus struct {
	mu          sync.Mutex
	next        int
	subscribers map[int]eventbus.Subscriber
}

func (b *fakeBus) Publish(ctx context.Context, eventType eventbus.Type, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return err
	}
	b.mu.Lock()
	subscribers := make([]eventbus.Subscriber, 0, len(b.subscribers))
	for _, fn := range b.subscribers {
		subscribers = append(subscribers, fn)
	}
	b.mu.Unlock()
	for _, fn := range subscribers {
		if err := fn(ctx, eventbus.Event{Type: eventType, Payload: raw}); err != nil {
			return err
		}
	}
	return nil
}

func (b *fakeBus) Subscribe(_ eventbus.Type, fn eventbus.Subscriber) func() {
	b.mu.Lock()
	defer b.mu.Unlock()
	if b.subscribers == nil {
		b.subscribers = make(map[int]eventbus.Subscriber)
	}
	b.next++
	id := b.next
	b.subscribers[id] = fn
	return func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		delete(b.subscribers, id)
	}
}

func (b *fakeBus) count() int {
	b.mu.Lock()
	defer b.mu.Unlock()
	return len(b.subscribers)
}

type harness struct {
	service     *Service
	permissions *fakePermissions
	slots       *MemorySlots
	bus         *fakeBus
}

type options struct {
	permission Permission
	planDenies bool
	envs       []string
}

func newHarness(t *testing.T, opts options) *harness {
	t.Helper()
	h := &harness{
		permissions: &fakePermissions{permission: opts.permission},
		slots:       NewMemorySlots(),
		bus:         &fakeBus{},
	}
	h.service = New(context.Background(), slog.New(slog.NewTextHandler(io.Discard, nil)), &Deps{
		Permissions:  h.permissions,
		Plans:        fakePlans{allowed: !opts.planDenies},
		Environments: fakeEnvironments{slugs: opts.envs},
		Slots:        h.slots,
		Bus:          h.bus,
	})
	h.service.now = func() time.Time { return time.UnixMilli(1700000000000) }
	t.Cleanup(h.service.Stop)
	return h
}

var (
	actor         = &auth.Identity{Actor: auth.ActorTypeUser, ActorID: uuid.New(), OrgID: uuid.New()}
	createInDev   = []models.Registration{{Event: models.SecretCreate, EnvironmentSlug: "dev", SecretPath: "/"}}
	slotsKey      = ConnectionSlotsKey(projectID)
	createDevRule = "secret:create|dev"
)

func (h *harness) fillSlots(t *testing.T, count int) {
	t.Helper()
	for i := range count {
		if ok, err := h.slots.Claim(context.Background(), slotsKey, fmt.Sprintf("other-%d", i), MaxConnectionsPerProject, ConnectionTTL); err != nil || !ok {
			t.Fatalf("fill slot %d: %v %v", i, ok, err)
		}
	}
}

func requireError(t *testing.T, err error, status int, name string) *errutil.Error {
	t.Helper()
	var apiErr *errutil.Error
	if !errors.As(err, &apiErr) {
		t.Fatalf("expected *errutil.Error, got %v", err)
	}
	if apiErr.Status != status || apiErr.Name != name {
		t.Fatalf("got %d %s (%s), want %d %s", apiErr.Status, apiErr.Name, apiErr.Message, status, name)
	}
	return apiErr
}

func (h *harness) requireNothingOpened(t *testing.T) {
	t.Helper()
	if members := h.slots.Members(slotsKey); len(members) != 0 {
		t.Fatalf("slots taken: %v", members)
	}
	if h.bus.count() != 0 || h.service.ActiveConnections(projectID, actor) != 0 {
		t.Fatal("a stream was left open")
	}
}

func nextChunk(t *testing.T, stream *Stream) string {
	t.Helper()
	select {
	case chunk, open := <-stream.Chunks():
		if !open {
			t.Fatal("stream closed")
		}
		return chunk
	default:
		t.Fatal("no frame queued")
		return ""
	}
}

func requireClosed(t *testing.T, stream *Stream) {
	t.Helper()
	for {
		select {
		case _, open := <-stream.Chunks():
			if !open {
				return
			}
		default:
			t.Fatal("stream still open")
		}
	}
}

func requireSilent(t *testing.T, stream *Stream) {
	t.Helper()
	select {
	case chunk := <-stream.Chunks():
		t.Fatalf("unexpected frame %q", chunk)
	default:
	}
}

func TestSubscribe_PermissionLookupFailure(t *testing.T) {
	h := newHarness(t, options{})
	h.permissions.set(nil, errutil.Forbidden("You are not a member of this project"))

	_, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)

	requireError(t, err, 403, "ForbiddenError")
	h.requireNothingOpened(t)
}

func TestSubscribe_RefusesRegistrationThePermissionLacks(t *testing.T) {
	h := newHarness(t, options{permission: allow("secret:update|dev")})

	_, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)

	apiErr := requireError(t, err, 403, "PermissionDenied")
	if apiErr.Message != "You are not allowed to subscribe-to-creation-events on secret-event-subscriptions" {
		t.Fatalf("message = %q", apiErr.Message)
	}
	h.requireNothingOpened(t)
}

func TestSubscribe_AllEnvironmentsNeedsEveryEnvironment(t *testing.T) {
	everywhere := []models.Registration{{Event: models.SecretCreate}}

	h := newHarness(t, options{permission: allow("secret:create|", "secret:create|dev"), envs: []string{"dev", "prod"}})
	_, err := h.service.Subscribe(context.Background(), actor, projectID, everywhere)
	requireError(t, err, 403, "PermissionDenied")
	h.requireNothingOpened(t)

	h = newHarness(t, options{permission: allow("secret:create|", "secret:create|dev", "secret:create|prod"), envs: []string{"dev", "prod"}})
	if _, err := h.service.Subscribe(context.Background(), actor, projectID, everywhere); err != nil {
		t.Fatal(err)
	}
}

func TestSubscribe_PermissionIsCheckedBeforeThePlan(t *testing.T) {
	h := newHarness(t, options{permission: allow(), planDenies: true})
	_, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)
	requireError(t, err, 403, "PermissionDenied")
}

func TestSubscribe_PlanWithoutEventSubscriptions(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule), planDenies: true})

	_, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)

	apiErr := requireError(t, err, 400, "BadRequest")
	if apiErr.Message != "Event subscriptions are not available on your current plan. Please upgrade to access this feature." {
		t.Fatalf("message = %q", apiErr.Message)
	}
	h.requireNothingOpened(t)
}

func TestSubscribe_TakesTheLastFreeSlot(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule)})
	h.fillSlots(t, MaxConnectionsPerProject-1)

	stream, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)
	if err != nil {
		t.Fatal(err)
	}

	if !strings.HasPrefix(stream.ID(), "sse-") {
		t.Fatalf("id = %q", stream.ID())
	}
	if got := len(h.slots.Members(slotsKey)); got != MaxConnectionsPerProject {
		t.Fatalf("slots = %d", got)
	}
	if h.service.ActiveConnections(projectID, actor) != 1 {
		t.Fatal("stream not counted")
	}
}

func TestSubscribe_RefusedWhenEverySlotIsTaken(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule)})
	h.fillSlots(t, MaxConnectionsPerProject)

	_, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)

	apiErr := requireError(t, err, 429, "RateLimitExceeded")
	want := "You have reached your maximum concurrent event subscriptions for this project. Your project supports 100 concurrent event subscriptions."
	if apiErr.Message != want {
		t.Fatalf("message = %q", apiErr.Message)
	}
	if got := len(h.slots.Members(slotsKey)); got != MaxConnectionsPerProject {
		t.Fatalf("slots = %d", got)
	}
	if h.bus.count() != 0 || h.service.ActiveConnections(projectID, actor) != 0 {
		t.Fatal("a stream was left open")
	}
}

func TestStreamClose_FreesTheSlot(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule)})
	stream, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)
	if err != nil {
		t.Fatal(err)
	}

	stream.Close()
	stream.Close()

	requireClosed(t, stream)
	h.requireNothingOpened(t)
}

func TestRenewSlots_TakesBackALostSlot(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule)})
	stream, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.slots.Release(context.Background(), slotsKey, stream.ID()); err != nil {
		t.Fatal(err)
	}

	h.service.renewSlots(context.Background())

	if members := h.slots.Members(slotsKey); len(members) != 1 || members[0] != stream.ID() {
		t.Fatalf("members = %v", members)
	}
	requireSilent(t, stream)
}

func TestRenewSlots_ClosesAStreamWhoseLostSlotWasTaken(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule)})
	stream, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)
	if err != nil {
		t.Fatal(err)
	}
	if err := h.slots.Release(context.Background(), slotsKey, stream.ID()); err != nil {
		t.Fatal(err)
	}
	h.fillSlots(t, MaxConnectionsPerProject)

	h.service.renewSlots(context.Background())

	want := "event: error\ndata: {\"message\":\"You have reached your maximum concurrent event subscriptions for this project. Your project supports 100 concurrent event subscriptions.\"}\n\n"
	if got := nextChunk(t, stream); got != want {
		t.Fatalf("frame = %q", got)
	}
	requireClosed(t, stream)
	if h.service.ActiveConnections(projectID, actor) != 0 {
		t.Fatal("stream still counted")
	}
}

func TestRefreshPermissions_ClosesAStreamThatLostPermission(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule)})
	stream, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)
	if err != nil {
		t.Fatal(err)
	}

	h.service.refreshPermissions(context.Background())
	requireSilent(t, stream)

	h.permissions.set(allow(), nil)
	h.service.refreshPermissions(context.Background())

	if got := nextChunk(t, stream); got != "event: error\ndata: {\"message\":\"Permission denied or refresh failed\"}\n\n" {
		t.Fatalf("frame = %q", got)
	}
	requireClosed(t, stream)
	h.requireNothingOpened(t)
}

func TestRefreshPermissions_NarrowedPermissionFiltersLaterEvents(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule)})
	register := []models.Registration{{Event: models.SecretCreate, EnvironmentSlug: "dev", SecretPath: "/app/**"}}
	h.permissions.set(fakePermission{allowed: map[string]bool{createDevRule: true}, pathPrefix: "/app"}, nil)
	stream, err := h.service.Subscribe(context.Background(), actor, projectID, register)
	if err != nil {
		t.Fatal(err)
	}

	h.permissions.set(fakePermission{allowed: map[string]bool{createDevRule: true}, pathPrefix: "/app/**"}, nil)
	h.service.refreshPermissions(context.Background())
	publish(t, h, &models.Payload{Type: models.SecretCreate, ProjectID: projectID, Environment: "dev", SecretPath: "/app/db", SecretKeys: []string{"A"}})

	requireSilent(t, stream)
}

func publish(t *testing.T, h *harness, payload *models.Payload) {
	t.Helper()
	if err := h.service.Publish(context.Background(), payload); err != nil {
		t.Fatal(err)
	}
}

func TestPublish_DeliversMatchingSecretEvent(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule)})
	stream, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)
	if err != nil {
		t.Fatal(err)
	}

	publish(t, h, &models.Payload{Type: models.SecretCreate, ProjectID: projectID, Environment: "dev", SecretPath: "/", SecretKeys: []string{"A", "B"}})

	want := "id: 1700000000000\nevent: secret:create\n" +
		`data: {"projectType":"secret-manager","data":{"eventType":"secret:create","payload":[{"environment":"dev","secretPath":"/","secretKey":"A"},{"environment":"dev","secretPath":"/","secretKey":"B"}]}}` + "\n\n"
	if got := nextChunk(t, stream); got != want {
		t.Fatalf("frame = %q", got)
	}
}

func TestPublish_ImportMutationCarriesNoKeys(t *testing.T) {
	h := newHarness(t, options{permission: allow("secret:import-mutation|dev")})
	stream, err := h.service.Subscribe(context.Background(), actor, projectID,
		[]models.Registration{{Event: models.SecretImportMutation, EnvironmentSlug: "dev", SecretPath: "/"}})
	if err != nil {
		t.Fatal(err)
	}

	publish(t, h, &models.Payload{Type: models.SecretImportMutation, ProjectID: projectID, Environment: "dev", SecretPath: "/"})

	want := "id: 1700000000000\nevent: secret:import-mutation\n" +
		`data: {"projectType":"secret-manager","data":{"eventType":"secret:import-mutation","payload":{"environment":"dev","secretPath":"/"}}}` + "\n\n"
	if got := nextChunk(t, stream); got != want {
		t.Fatalf("frame = %q", got)
	}
}

func TestPublish_SkipsEventsTheStreamDidNotAskFor(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule, "secret:create|prod", "secret:update|dev")})
	stream, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)
	if err != nil {
		t.Fatal(err)
	}

	for _, payload := range []*models.Payload{
		{Type: models.SecretCreate, ProjectID: "project-2", Environment: "dev", SecretPath: "/", SecretKeys: []string{"A"}},
		{Type: models.SecretUpdate, ProjectID: projectID, Environment: "dev", SecretPath: "/", SecretKeys: []string{"A"}},
		{Type: models.SecretCreate, ProjectID: projectID, Environment: "prod", SecretPath: "/", SecretKeys: []string{"A"}},
		{Type: models.SecretCreate, ProjectID: projectID, Environment: "dev", SecretPath: "/app", SecretKeys: []string{"A"}},
	} {
		publish(t, h, payload)
	}

	requireSilent(t, stream)
}

func TestPingStreams_SendsPing(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule)})
	stream, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)
	if err != nil {
		t.Fatal(err)
	}

	h.service.pingStreams()

	if got := nextChunk(t, stream); got != "event: ping\n\n" {
		t.Fatalf("frame = %q", got)
	}
}

func TestStream_SlowClientIsDisconnected(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule)})
	stream, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)
	if err != nil {
		t.Fatal(err)
	}

	for range streamBuffer + 1 {
		h.service.pingStreams()
	}

	requireClosed(t, stream)
	h.requireNothingOpened(t)
}

func TestStop_ClosesEveryStream(t *testing.T) {
	h := newHarness(t, options{permission: allow(createDevRule)})
	stream, err := h.service.Subscribe(context.Background(), actor, projectID, createInDev)
	if err != nil {
		t.Fatal(err)
	}
	h.service.Start(context.Background())

	h.service.Stop()

	requireClosed(t, stream)
	h.requireNothingOpened(t)
}
