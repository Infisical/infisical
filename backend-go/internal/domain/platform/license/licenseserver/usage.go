package licenseserver

import (
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"
	"time"
)

// UsageSource says which kind of instance a usage report comes from.
type UsageSource string

const (
	UsageSourceCloud      UsageSource = "cloud"
	UsageSourceSelfHosted UsageSource = "self-hosted"
)

// UsageSnapshot is the current value of one count meter.
type UsageSnapshot struct {
	DimensionKey string
	Value        int
	ObservedAt   time.Time
	Source       UsageSource
}

// SnapshotOutcome is the License Server's final answer to a snapshot. Anything it cannot answer
// finally is an error, so the queue retries.
type SnapshotOutcome string

const (
	SnapshotReported SnapshotOutcome = "reported"
	// SnapshotNoLicense: the org has no license to bill.
	SnapshotNoLicense SnapshotOutcome = "no-license"
	// SnapshotNotPriced: no active product on the license prices this dimension.
	SnapshotNotPriced SnapshotOutcome = "not-priced"
)

// MeteringEvent is one billable fact. OccurredAt is an ISO 8601 timestamp, kept as the queue carried it.
type MeteringEvent struct {
	EventID      string
	DimensionKey string
	Quantity     float64
	OccurredAt   string
}

// EventsOutcome is the final answer to a batch of metering events.
type EventsOutcome struct {
	// Rejected means the License Server will never take these events; Reason says why.
	Rejected bool
	Reason   string
	Accepted int
	Deduped  int
}

func (c *Client) ReportSnapshot(ctx context.Context, orgID string, snapshot UsageSnapshot) (SnapshotOutcome, error) {
	if !c.CanReportUsage() {
		return SnapshotReported, nil
	}
	body := map[string]any{"snapshots": []map[string]any{{
		"dimension_key": snapshot.DimensionKey,
		"value":         snapshot.Value,
		"observed_at":   isoTimestamp(snapshot.ObservedAt),
		"idempotency_key": fmt.Sprintf("%s:%s:%s:%d",
			snapshot.Source, orgID, snapshot.DimensionKey, snapshot.ObservedAt.UnixMilli()),
		"source": snapshot.Source,
	}}}
	_, err := c.postUsage(ctx, orgID, "usage-snapshots", body)
	var refused *UsageReportError
	switch {
	case err == nil:
		return SnapshotReported, nil
	case errors.As(err, &refused) && refused.isLicenseNotFound():
		return SnapshotNoLicense, nil
	case errors.As(err, &refused) && refused.isDimensionNotPriced():
		return SnapshotNotPriced, nil
	default:
		return "", err
	}
}

func (c *Client) ReportEvents(ctx context.Context, orgID string, events []MeteringEvent, source UsageSource) (EventsOutcome, error) {
	if !c.CanReportUsage() {
		return EventsOutcome{}, nil
	}
	outcome := EventsOutcome{}
	for start := 0; start < len(events); start += MaxUsageEventsPerRequest {
		chunk := events[start:min(start+MaxUsageEventsPerRequest, len(events))]
		payload := make([]map[string]any, 0, len(chunk))
		for _, event := range chunk {
			payload = append(payload, map[string]any{
				"event_id":      event.EventID,
				"dimension_key": event.DimensionKey,
				"quantity":      event.Quantity,
				"occurred_at":   event.OccurredAt,
				"source":        source,
			})
		}
		raw, err := c.postUsage(ctx, orgID, "usage-events", map[string]any{"events": payload})
		var refused *UsageReportError
		if errors.As(err, &refused) && (refused.Status == http.StatusUnprocessableEntity || refused.isLicenseNotFound()) {
			reason := strings.TrimSpace(fmt.Sprintf("%d %s", refused.Status, refused.ServerMessage))
			return EventsOutcome{Rejected: true, Reason: reason}, nil
		}
		if err != nil {
			return EventsOutcome{}, err
		}
		var answer struct {
			Results []struct {
				Status string `json:"status"`
			} `json:"results"`
		}
		if err := json.Unmarshal(raw, &answer); err != nil {
			return EventsOutcome{}, fmt.Errorf("licenseserver.ReportEvents: %w", err)
		}
		for _, result := range answer.Results {
			if result.Status == "deduped" {
				outcome.Deduped++
			} else {
				outcome.Accepted++
			}
		}
	}
	return outcome, nil
}

func (c *Client) postUsage(ctx context.Context, orgID, resource string, body any) ([]byte, error) {
	res, err := c.send(ctx, request{method: http.MethodPost, path: orgScoped(orgID, "/"+resource), body: body})
	if err != nil {
		return nil, err
	}
	defer res.Body.Close()
	raw, _ := io.ReadAll(io.LimitReader(res.Body, maxResponseBytes))
	if res.StatusCode >= 200 && res.StatusCode < 300 {
		return raw, nil
	}
	var refusal struct {
		Message string `json:"message"`
		Error   string `json:"error"`
	}
	_ = json.Unmarshal(raw, &refusal)
	serverMessage := refusal.Message
	if serverMessage == "" {
		serverMessage = refusal.Error
	}
	return nil, &UsageReportError{Status: res.StatusCode, ServerMessage: serverMessage, requestID: readRequestID(res)}
}

// isoTimestamp matches JavaScript's Date.toISOString, which the License Server has always received.
func isoTimestamp(t time.Time) string {
	return t.UTC().Format("2006-01-02T15:04:05.000Z")
}
