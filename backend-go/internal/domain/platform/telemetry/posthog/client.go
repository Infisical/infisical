// Package posthog sends product analytics to PostHog's batch API.
//
// It speaks the HTTP API directly instead of using an SDK: the backend only captures events and
// identifies groups, and the batch endpoint is one JSON POST.
package posthog

import (
	"bytes"
	"context"
	"encoding/json"
	"fmt"
	"github.com/infisical/api/internal/platform/egress"
	"io"
	"log/slog"
	"net/http"
	"strings"
	"sync"
	"time"
)

const (
	// The posthog-node defaults the TS backend ran with.
	flushAt       = 20
	flushInterval = 10 * time.Second
	maxQueueSize  = 1000
	sendTimeout   = 10 * time.Second
)

// Message is one event of a batch.
type Message struct {
	Event      string         `json:"event"`
	DistinctID string         `json:"distinct_id"`
	Properties map[string]any `json:"properties"`
	Timestamp  time.Time      `json:"timestamp"`
	Type       string         `json:"type"`
	// UUID lets PostHog drop an event it already has; empty for events sent once.
	UUID string `json:"uuid,omitempty"`
}

// Client queues messages and sends them in batches. Sending never blocks a request: a full queue
// drops its oldest message, and a batch PostHog refuses is logged and dropped.
type Client struct {
	logger   *slog.Logger
	http     *http.Client
	endpoint string
	apiKey   string
	now      func() time.Time

	mu     sync.Mutex
	queue  []Message
	wake   chan struct{}
	closed chan struct{}
}

// New starts the sender; it flushes what is queued and stops when ctx ends.
func New(ctx context.Context, logger *slog.Logger, policy egress.Policy, host, apiKey string) *Client {
	c := &Client{
		logger: logger, http: policy.HTTPClient(rangeSendTimeout),
		endpoint: strings.TrimRight(host, "/") + "/batch/", apiKey: apiKey, now: time.Now,
		wake: make(chan struct{}, 1), closed: make(chan struct{}),
	}
	go c.run(ctx)
	return c
}

// Capture records an event. groups maps a group type to the group the event belongs to.
func (c *Client) Capture(event, distinctID string, properties map[string]any, groups map[string]string) {
	sent := make(map[string]any, len(properties)+3)
	for key, value := range properties {
		sent[key] = value
	}
	if len(groups) > 0 {
		sent["$groups"] = groups
	}
	c.enqueue(event, distinctID, sent)
}

// GroupIdentify sets a group's properties.
func (c *Client) GroupIdentify(groupType, groupKey, distinctID string, properties map[string]any) {
	c.enqueue("$groupidentify", groupDistinctID(groupType, groupKey, distinctID), map[string]any{
		"$group_type": groupType, "$group_key": groupKey, "$group_set": properties,
	})
}

// Identify sets a person's properties.
func (c *Client) Identify(distinctID string, properties map[string]any) {
	c.enqueue("$identify", distinctID, map[string]any{"$set": properties})
}

func (c *Client) enqueue(event, distinctID string, properties map[string]any) {
	properties["$lib"] = "infisical-go"
	// The server's address says nothing about where the actor is.
	properties["$geoip_disable"] = true

	c.mu.Lock()
	if len(c.queue) >= maxQueueSize {
		c.queue = c.queue[1:]
	}
	c.queue = append(c.queue, Message{Event: event, DistinctID: distinctID, Properties: properties, Timestamp: c.now().UTC(), Type: "capture"})
	full := len(c.queue) >= flushAt
	c.mu.Unlock()
	if full {
		select {
		case c.wake <- struct{}{}:
		default:
		}
	}
}

// Done is closed once the sender has stopped, after its last flush.
func (c *Client) Done() <-chan struct{} { return c.closed }

func (c *Client) run(ctx context.Context) {
	defer close(c.closed)
	ticker := time.NewTicker(flushInterval)
	defer ticker.Stop()
	for {
		select {
		case <-ctx.Done():
			flushCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), sendTimeout)
			c.Flush(flushCtx)
			cancel()
			return
		case <-ticker.C:
		case <-c.wake:
		}
		c.Flush(ctx)
	}
}

// Flush sends everything queued now.
func (c *Client) Flush(ctx context.Context) {
	for {
		c.mu.Lock()
		batch := c.queue[:min(len(c.queue), flushAt)]
		c.queue = c.queue[len(batch):]
		c.mu.Unlock()
		if len(batch) == 0 {
			return
		}
		if err := c.send(ctx, batch, sendTimeout); err != nil {
			c.logger.ErrorContext(ctx, "Failed to send PostHog events", slog.Int("events", len(batch)), slog.Any("error", err))
		}
	}
}

func (c *Client) send(ctx context.Context, batch []Message, timeout time.Duration) error {
	ctx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()
	body, err := json.Marshal(map[string]any{"api_key": c.apiKey, "batch": batch, "sent_at": c.now().UTC()})
	if err != nil {
		return fmt.Errorf("encode batch: %w", err)
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, c.endpoint, bytes.NewReader(body))
	if err != nil {
		return err
	}
	req.Header.Set("Content-Type", "application/json")
	res, err := c.http.Do(req)
	if err != nil {
		return err
	}
	defer res.Body.Close()
	_, _ = io.Copy(io.Discard, io.LimitReader(res.Body, 1<<16))
	if res.StatusCode >= http.StatusBadRequest {
		return &RefusedError{Status: res.StatusCode}
	}
	return nil
}

// groupDistinctID is the person a group identify is attributed to: the actor when there is one,
// otherwise the placeholder PostHog's own clients use for a group.
func groupDistinctID(groupType, groupKey, distinctID string) string {
	if distinctID != "" {
		return distinctID
	}
	return "$" + groupType + "_" + groupKey
}
