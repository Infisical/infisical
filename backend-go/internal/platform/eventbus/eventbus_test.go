package eventbus_test

import (
	"context"
	"encoding/json"
	"errors"
	"io"
	"log/slog"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"

	"github.com/infisical/api/internal/platform/eventbus"
)

type recorder struct {
	mu     sync.Mutex
	events []eventbus.Event
}

func (r *recorder) handle(_ context.Context, e eventbus.Event) error {
	r.mu.Lock()
	defer r.mu.Unlock()
	r.events = append(r.events, e)
	return nil
}

func (r *recorder) all() []eventbus.Event {
	r.mu.Lock()
	defer r.mu.Unlock()
	return append([]eventbus.Event(nil), r.events...)
}

func waitFor(t *testing.T, cond func() bool) {
	t.Helper()
	deadline := time.Now().Add(2 * time.Second)
	for !cond() {
		if time.Now().After(deadline) {
			t.Fatal("condition not met in time")
		}
		time.Sleep(5 * time.Millisecond)
	}
}

func newBus(t *testing.T, mr *miniredis.Miniredis) (*eventbus.Bus, *redis.Client) {
	t.Helper()
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	bus := eventbus.New(rdb, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err := bus.Start(context.Background()); err != nil {
		t.Fatalf("Start: %v", err)
	}
	t.Cleanup(func() {
		bus.Close(context.Background())
		_ = rdb.Close()
	})
	return bus, rdb
}

func TestPublish_DeliversLocallyOnceAndToOtherProcesses(t *testing.T) {
	mr := miniredis.RunT(t)
	a, _ := newBus(t, mr)
	b, _ := newBus(t, mr)
	var local, remote, otherType recorder
	a.Subscribe(eventbus.ProjectEvents, local.handle)
	b.Subscribe(eventbus.ProjectEvents, remote.handle)
	b.Subscribe(eventbus.PamSessionTerminated, otherType.handle)

	if err := a.Publish(context.Background(), eventbus.ProjectEvents, map[string]string{"projectId": "p1"}); err != nil {
		t.Fatalf("Publish: %v", err)
	}

	if got := local.all(); len(got) != 1 {
		t.Fatalf("local subscriber got %d events synchronously, want 1", len(got))
	}
	waitFor(t, func() bool { return len(remote.all()) == 1 })
	time.Sleep(50 * time.Millisecond)
	if got := local.all(); len(got) != 1 {
		t.Fatalf("publisher replayed its own event: %d deliveries", len(got))
	}
	if got := otherType.all(); len(got) != 0 {
		t.Fatalf("subscriber of another type got %d events", len(got))
	}

	got := remote.all()[0]
	var payload map[string]string
	if err := json.Unmarshal(got.Payload, &payload); err != nil || payload["projectId"] != "p1" {
		t.Fatalf("payload = %s (%v)", got.Payload, err)
	}
	if got.Type != eventbus.ProjectEvents || got.SourceContainer == "" {
		t.Fatalf("envelope = %+v", got)
	}
	if _, err := time.Parse("2006-01-02T15:04:05.000Z", got.Timestamp); err != nil {
		t.Fatalf("timestamp %q is not a JS ISO string: %v", got.Timestamp, err)
	}
}

func TestSubscribe_UnsubscribeStopsDelivery(t *testing.T) {
	mr := miniredis.RunT(t)
	bus, _ := newBus(t, mr)
	var rec recorder
	unsubscribe := bus.Subscribe(eventbus.ProjectEvents, rec.handle)
	unsubscribe()
	unsubscribe()

	if err := bus.Publish(context.Background(), eventbus.ProjectEvents, nil); err != nil {
		t.Fatalf("Publish: %v", err)
	}
	if got := rec.all(); len(got) != 0 {
		t.Fatalf("got %d events after unsubscribe", len(got))
	}
}

func TestPublish_FailingSubscriberDoesNotBlockOthers(t *testing.T) {
	mr := miniredis.RunT(t)
	bus, _ := newBus(t, mr)
	var rec recorder
	bus.Subscribe(eventbus.ProjectEvents, func(context.Context, eventbus.Event) error { return errors.New("boom") })
	bus.Subscribe(eventbus.ProjectEvents, func(context.Context, eventbus.Event) error { panic("boom") })
	bus.Subscribe(eventbus.ProjectEvents, rec.handle)

	if err := bus.Publish(context.Background(), eventbus.ProjectEvents, nil); err != nil {
		t.Fatalf("Publish: %v", err)
	}
	if got := rec.all(); len(got) != 1 {
		t.Fatalf("healthy subscriber got %d events, want 1", len(got))
	}
}

func TestReceive_IgnoresInvalidMessages(t *testing.T) {
	mr := miniredis.RunT(t)
	bus, rdb := newBus(t, mr)
	var rec recorder
	bus.Subscribe(eventbus.ProjectEvents, rec.handle)
	ctx := context.Background()

	for _, message := range []string{
		`not json`,
		`{"type":"unknown.type","timestamp":"2026-01-01T00:00:00.000Z","sourceContainer":"c"}`,
		`{"type":"project.events","timestamp":"yesterday","sourceContainer":"c"}`,
		`{"type":"project.events","timestamp":"2026-01-01T00:00:00.000Z"}`,
	} {
		if err := rdb.Publish(ctx, eventbus.Topic, message).Err(); err != nil {
			t.Fatal(err)
		}
	}
	valid := `{"type":"project.events","timestamp":"2026-01-01T00:00:00.000Z","sourceContainer":"container-ts","payload":{"a":1}}`
	if err := rdb.Publish(ctx, eventbus.Topic, valid).Err(); err != nil {
		t.Fatal(err)
	}

	waitFor(t, func() bool { return len(rec.all()) == 1 })
	if got := rec.all()[0]; got.SourceContainer != "container-ts" {
		t.Fatalf("delivered %+v, want only the valid event", got)
	}
}

func TestPublish_RedisDownStillDeliversLocally(t *testing.T) {
	mr := miniredis.RunT(t)
	bus, _ := newBus(t, mr)
	var rec recorder
	bus.Subscribe(eventbus.ProjectEvents, rec.handle)
	mr.Close()

	err := bus.Publish(context.Background(), eventbus.ProjectEvents, nil)
	if err == nil {
		t.Fatal("Publish succeeded with Redis down")
	}
	if got := rec.all(); len(got) != 1 {
		t.Fatalf("local subscriber got %d events, want 1", len(got))
	}
}

func TestClose_DropsSubscribers(t *testing.T) {
	mr := miniredis.RunT(t)
	rdb := redis.NewClient(&redis.Options{Addr: mr.Addr()})
	defer rdb.Close()
	bus := eventbus.New(rdb, slog.New(slog.NewTextHandler(io.Discard, nil)))
	if err := bus.Start(context.Background()); err != nil {
		t.Fatal(err)
	}
	var rec recorder
	bus.Subscribe(eventbus.ProjectEvents, rec.handle)
	bus.Close(context.Background())

	_ = bus.Publish(context.Background(), eventbus.ProjectEvents, nil)
	if got := rec.all(); len(got) != 0 {
		t.Fatalf("got %d events after Close", len(got))
	}
}
