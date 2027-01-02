// Package eventbus fans small notifications out to every Infisical process.
//
// A published event is handed to the subscribers in this process straight away
// and broadcast over one Redis pub/sub channel; every other process replays it
// to its own subscribers. Delivery is best effort (Redis pub/sub keeps nothing
// for a process that is down), so it carries hints such as "a project changed"
// or "terminate this session", never work that must happen: that goes through
// the queue or the event outbox.
package eventbus

import (
	"context"
	"crypto/rand"
	"encoding/json"
	"errors"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/redis/go-redis/v9"
)

// Topic is the Redis channel shared by every core server, the same one the
// TypeScript backend uses so both can run side by side during the migration.
const Topic = "infisical::core-servers"

// Type names what an event is about.
type Type string

const (
	ProjectEvents        Type = "project.events"
	PamSessionTerminated Type = "pam.session.terminated"
)

func (t Type) valid() bool {
	return t == ProjectEvents || t == PamSessionTerminated
}

// Event is the JSON envelope on the wire.
type Event struct {
	Type            Type            `json:"type"`
	Timestamp       string          `json:"timestamp"`
	SourceContainer string          `json:"sourceContainer"`
	Payload         json.RawMessage `json:"payload,omitempty"`
}

// Subscriber receives events of the type it subscribed to. It is called from
// the publishing goroutine or from the Redis receive loop, so it must not
// block; an error is logged and does not affect other subscribers.
type Subscriber func(ctx context.Context, event Event) error

// Redis is the part of the client the bus uses.
type Redis interface {
	Publish(ctx context.Context, channel string, message any) *redis.IntCmd
	Subscribe(ctx context.Context, channels ...string) *redis.PubSub
}

// Bus is safe for concurrent use. The zero value is not usable; call New.
type Bus struct {
	redis       Redis
	logger      *slog.Logger
	containerID string
	now         func() time.Time

	mu          sync.RWMutex
	subscribers map[Type]map[uint64]Subscriber
	nextID      uint64

	pubsub *redis.PubSub
	done   chan struct{}
}

func New(rdb Redis, logger *slog.Logger) *Bus {
	return &Bus{
		redis:       rdb,
		logger:      logger,
		containerID: "container-" + rand.Text(),
		now:         time.Now,
		subscribers: make(map[Type]map[uint64]Subscriber),
	}
}

// Start subscribes to the Redis topic and replays events from other processes
// to local subscribers until Close.
func (b *Bus) Start(ctx context.Context) error {
	pubsub := b.redis.Subscribe(ctx, Topic)
	if _, err := pubsub.Receive(ctx); err != nil {
		return fmt.Errorf("eventbus: subscribe to %s: %w", Topic, errors.Join(err, pubsub.Close()))
	}
	b.pubsub = pubsub
	b.done = make(chan struct{})
	messages := pubsub.Channel()
	go func() {
		defer close(b.done)
		for msg := range messages {
			b.receive(ctx, msg.Payload)
		}
	}()
	b.logger.InfoContext(ctx, "Event bus initialized", slog.String("containerId", b.containerID))
	return nil
}

func (b *Bus) receive(ctx context.Context, message string) {
	var event Event
	if err := json.Unmarshal([]byte(message), &event); err != nil {
		b.logger.ErrorContext(ctx, "Error parsing event from channel "+Topic, slog.Any("error", err))
		return
	}
	if !event.Type.valid() || event.SourceContainer == "" {
		b.logger.ErrorContext(ctx, "Invalid event received on channel "+Topic, slog.String("message", message))
		return
	}
	if _, err := time.Parse(time.RFC3339Nano, event.Timestamp); err != nil {
		b.logger.ErrorContext(ctx, "Invalid event received on channel "+Topic, slog.String("message", message))
		return
	}
	if event.SourceContainer == b.containerID {
		return
	}
	b.deliver(ctx, event)
}

// Publish delivers to local subscribers first, then broadcasts. The returned
// error is the broadcast failing; local delivery has already happened.
func (b *Bus) Publish(ctx context.Context, eventType Type, payload any) error {
	raw, err := json.Marshal(payload)
	if err != nil {
		return fmt.Errorf("eventbus: encode %s payload: %w", eventType, err)
	}
	event := Event{
		Type:            eventType,
		Timestamp:       b.now().UTC().Format("2006-01-02T15:04:05.000Z"),
		SourceContainer: b.containerID,
		Payload:         raw,
	}
	b.deliver(ctx, event)

	encoded, err := json.Marshal(event)
	if err != nil {
		return fmt.Errorf("eventbus: encode %s event: %w", eventType, err)
	}
	if err := b.redis.Publish(ctx, Topic, encoded).Err(); err != nil {
		return fmt.Errorf("eventbus: publish %s: %w", eventType, err)
	}
	return nil
}

// Subscribe registers fn for one event type and returns the function that
// removes it.
func (b *Bus) Subscribe(eventType Type, fn Subscriber) (unsubscribe func()) {
	b.mu.Lock()
	defer b.mu.Unlock()
	b.nextID++
	id := b.nextID
	if b.subscribers[eventType] == nil {
		b.subscribers[eventType] = make(map[uint64]Subscriber)
	}
	b.subscribers[eventType][id] = fn
	return func() {
		b.mu.Lock()
		defer b.mu.Unlock()
		delete(b.subscribers[eventType], id)
	}
}

func (b *Bus) deliver(ctx context.Context, event Event) {
	b.mu.RLock()
	subscribers := make([]Subscriber, 0, len(b.subscribers[event.Type]))
	for _, fn := range b.subscribers[event.Type] {
		subscribers = append(subscribers, fn)
	}
	b.mu.RUnlock()

	for _, fn := range subscribers {
		b.call(ctx, fn, event)
	}
}

func (b *Bus) call(ctx context.Context, fn Subscriber, event Event) {
	defer func() {
		if r := recover(); r != nil {
			b.logSubscriberError(ctx, event.Type, fmt.Errorf("panic: %v", r))
		}
	}()
	if err := fn(ctx, event); err != nil {
		b.logSubscriberError(ctx, event.Type, err)
	}
}

func (b *Bus) logSubscriberError(ctx context.Context, eventType Type, err error) {
	b.logger.ErrorContext(ctx, fmt.Sprintf("Error in event bus subscriber for event type: %s", eventType), slog.Any("error", err))
}

// Close stops the Redis subscription, waits for the receive loop and drops
// every subscriber.
func (b *Bus) Close(ctx context.Context) {
	if b.pubsub != nil {
		if err := b.pubsub.Close(); err != nil {
			b.logger.ErrorContext(ctx, "Error closing event bus Redis connections", slog.Any("error", err))
		}
		<-b.done
		b.pubsub = nil
	}
	b.mu.Lock()
	b.subscribers = make(map[Type]map[uint64]Subscriber)
	b.mu.Unlock()
	b.logger.InfoContext(ctx, "Event bus closed", slog.String("containerId", b.containerID))
}
