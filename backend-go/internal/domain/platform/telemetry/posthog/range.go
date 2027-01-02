package posthog

import (
	"context"
	"fmt"
	"net/http"
	"time"

	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
)

// rangeBatchSize is the most events sent in one request. Uploads are most of an aggregation run,
// so a range is sent in as few requests as PostHog allows.
const rangeBatchSize = 1000

// RefusedError is a batch PostHog answered with an error status.
type RefusedError struct{ Status int }

func (e *RefusedError) Error() string { return fmt.Sprintf("PostHog answered %d", e.Status) }

// Permanent reports a refusal no retry can fix: a 4xx other than 408 and 429.
func (e *RefusedError) Permanent() bool {
	return e.Status >= 400 && e.Status < 500 && e.Status != http.StatusRequestTimeout && e.Status != http.StatusTooManyRequests
}

// RangeBatch holds the events of one aggregated range apart from the client's queue, which also
// carries live events, so an error from Send is about this range only.
type RangeBatch struct {
	client   *Client
	messages []Message
}

func (c *Client) NewRangeBatch() telemetryservice.RangeBatch { return &RangeBatch{client: c} }

func (b *RangeBatch) Capture(event telemetryservice.RangeEvent) {
	properties := make(map[string]any, len(event.Properties)+3)
	for key, value := range event.Properties {
		properties[key] = value
	}
	if len(event.Groups) > 0 {
		properties["$groups"] = event.Groups
	}
	b.add(Message{Event: event.Name, DistinctID: event.DistinctID, Properties: properties, Timestamp: event.Timestamp, UUID: event.ID})
}

func (b *RangeBatch) GroupIdentify(groupType, groupKey, distinctID string, properties map[string]any) {
	b.add(Message{Event: "$groupidentify", DistinctID: groupDistinctID(groupType, groupKey, distinctID), Timestamp: b.client.now().UTC(), Properties: map[string]any{
		"$group_type": groupType, "$group_key": groupKey, "$group_set": properties,
	}})
}

func (b *RangeBatch) add(message Message) {
	message.Properties["$lib"] = "infisical-go"
	message.Properties["$geoip_disable"] = true
	message.Type = "capture"
	b.messages = append(b.messages, message)
}

// Send uploads the range one request at a time and stops at the first that is not accepted.
func (b *RangeBatch) Send(ctx context.Context) error {
	for start := 0; start < len(b.messages); start += rangeBatchSize {
		end := min(start+rangeBatchSize, len(b.messages))
		if err := b.client.send(ctx, b.messages[start:end], rangeSendTimeout); err != nil {
			return err
		}
	}
	return nil
}

// A request of a thousand events can take longer than one of twenty.
const rangeSendTimeout = 60 * time.Second
