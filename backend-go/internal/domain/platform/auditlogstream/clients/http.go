// Package clients holds one client per log stream destination (Datadog, Splunk, ...), shared by
// stream administration and delivery.
// Spec: backend/src/domains/platform/audit-log-storage/ee/clients/{log-stream-http,*/client}.ts.
package clients

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"time"

	"github.com/infisical/api/internal/domain/platform/auditlogstream/models"
	"github.com/infisical/api/internal/platform/egress"
	"github.com/infisical/api/internal/platform/errutil"
)

const (
	// TestTimeout bounds test sends and single events: a slow destination would hold up the
	// crowded delivery queue.
	TestTimeout = 5 * time.Second
	// BatchTimeout gives a batch, which carries many events to a remote intake, more headroom.
	BatchTimeout = 30 * time.Second
)

// Event is one audit log as a destination receives it.
type Event = map[string]any

// BatchLimit caps one request to a destination.
type BatchLimit struct {
	MaxLogs  int
	MaxBytes int
}

// Option is a provider a stream can be created for.
type Option struct {
	Name     string
	Provider models.Provider
}

// HTTP posts to a log stream destination through the egress policy, which refuses internal
// addresses unless the instance allows them.
type HTTP struct {
	test  *http.Client
	batch *http.Client
}

func NewHTTP(policy egress.Policy) *HTTP {
	return &HTTP{test: policy.HTTPClient(TestTimeout), batch: policy.HTTPClient(BatchTimeout)}
}

func (h *HTTP) post(ctx context.Context, client *http.Client, url string, body []byte, headers map[string]string) error {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, url, bytes.NewReader(body))
	if err != nil {
		return err
	}
	for key, value := range headers {
		req.Header.Set(key, value)
	}
	res, err := client.Do(req)
	if err != nil {
		if errors.Is(err, egress.ErrBlocked) {
			return errors.New("Local IPs not allowed as URL") //nolint:staticcheck // the message the TS backend sends
		}
		return err
	}
	defer res.Body.Close()               //nolint:errcheck // nothing to do about a failed close
	_, _ = io.Copy(io.Discard, res.Body) //nolint:errcheck // the body is only drained so the connection is reused
	if res.StatusCode < http.StatusOK || res.StatusCode >= http.StatusMultipleChoices {
		return fmt.Errorf("Request failed with status code %d", res.StatusCode) //nolint:staticcheck // axios' message, shown to the admin
	}
	return nil
}

// PostOne sends a single event or test payload.
func (h *HTTP) PostOne(ctx context.Context, url string, body []byte, headers map[string]string) error {
	return h.post(ctx, h.test, url, body, headers)
}

// PostBatch sends a batch of events.
func (h *HTTP) PostBatch(ctx context.Context, url string, body []byte, headers map[string]string) error {
	return h.post(ctx, h.batch, url, body, headers)
}

// TestSend checks a destination takes what the stream would send. A destination that refuses or
// cannot be reached is the caller's to fix, so it is a bad request.
func (h *HTTP) TestSend(ctx context.Context, destinationName, url string, body []byte, headers map[string]string) error {
	if err := h.PostOne(ctx, url, body, headers); err != nil {
		return errutil.BadRequest("Failed to connect with %s: %s", destinationName, err.Error()).WithErr(err)
	}
	return nil
}

var pingEvent = Event{"ping": "ok"}

func mustJSON(value any) []byte {
	encoded, err := json.Marshal(value)
	if err != nil {
		panic(fmt.Sprintf("auditlogstream: unencodable payload: %v", err))
	}
	return encoded
}

// ndjson is newline-delimited JSON, which Cribl's and Sumo Logic's HTTP sources ingest.
func ndjson(events []Event) ([]byte, error) {
	var body bytes.Buffer
	for i, event := range events {
		encoded, err := json.Marshal(event)
		if err != nil {
			return nil, err
		}
		if i > 0 {
			body.WriteByte('\n')
		}
		body.Write(encoded)
	}
	return body.Bytes(), nil
}

func decode[T any](raw json.RawMessage) (*T, error) {
	var credentials T
	if err := json.Unmarshal(raw, &credentials); err != nil {
		return nil, fmt.Errorf("log stream credentials: %w", err)
	}
	return &credentials, nil
}

func withField(event Event, key string, value any) Event {
	out := make(Event, len(event)+1)
	for k, v := range event {
		out[k] = v
	}
	out[key] = value
	return out
}

// eventTime is when the event happened; the send time stands in only for a payload with no usable
// createdAt, since delivery can lag the event by minutes (retry backoff) or months (a backfill).
func eventTime(event Event, now time.Time) time.Time {
	switch createdAt := event["createdAt"].(type) {
	case time.Time:
		return createdAt
	case string:
		if parsed, err := time.Parse(time.RFC3339Nano, createdAt); err == nil {
			return parsed
		}
	}
	return now
}
