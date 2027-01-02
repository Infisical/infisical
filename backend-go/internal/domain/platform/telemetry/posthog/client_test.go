package posthog

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/infisical/api/internal/platform/egress"
	"io"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"sync"
	"testing"
	"time"

	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
)

func TestClient_FlushSendsBatchesWithGroups(t *testing.T) {
	var mu sync.Mutex
	var batches []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		mu.Lock()
		batches = append(batches, body)
		mu.Unlock()
		if r.URL.Path != "/batch/" {
			t.Errorf("path = %s", r.URL.Path)
		}
	}))
	defer server.Close()

	ctx, cancel := context.WithCancel(context.Background())
	client := New(ctx, slog.New(slog.DiscardHandler), egress.Policy{AllowInternal: true}, server.URL+"/", "phc_test")
	properties := map[string]any{"plan": "pro"}
	client.Capture("Billing Plan Upgraded", "ada@example.com", properties, map[string]string{"organization": "org-1"})
	client.GroupIdentify("organization", "org-1", "ada@example.com", map[string]any{"name": "Acme"})
	if len(properties) != 1 {
		t.Fatalf("Capture changed the caller's properties: %v", properties)
	}
	// Ending the context flushes what is queued.
	cancel()
	<-client.Done()

	if len(batches) != 1 || batches[0]["api_key"] != "phc_test" {
		t.Fatalf("batches = %v", batches)
	}
	events := batches[0]["batch"].([]any)
	capture := events[0].(map[string]any)
	sent := capture["properties"].(map[string]any)
	if capture["event"] != "Billing Plan Upgraded" || capture["distinct_id"] != "ada@example.com" || sent["plan"] != "pro" ||
		sent["$groups"].(map[string]any)["organization"] != "org-1" || sent["$geoip_disable"] != true {
		t.Fatalf("capture = %v", capture)
	}
	identify := events[1].(map[string]any)
	group := identify["properties"].(map[string]any)
	if identify["event"] != "$groupidentify" || group["$group_key"] != "org-1" || group["$group_set"].(map[string]any)["name"] != "Acme" {
		t.Fatalf("identify = %v", identify)
	}
}

func TestClient_FullQueueDropsOldest(t *testing.T) {
	ctx, cancel := context.WithCancel(context.Background())
	cancel()
	client := New(ctx, slog.New(slog.DiscardHandler), egress.Policy{AllowInternal: true}, "http://127.0.0.1:0", "key")
	<-client.Done()
	for i := range maxQueueSize + 5 {
		client.Capture("e", "d", map[string]any{"i": i}, nil)
	}
	if len(client.queue) != maxQueueSize || client.queue[0].Properties["i"] != 5 {
		t.Fatalf("queue holds %d, first %v", len(client.queue), client.queue[0].Properties["i"])
	}
}

func TestRangeBatch_SendReportsRefusalAndCarriesRangeIDs(t *testing.T) {
	status := http.StatusOK
	var batches []map[string]any
	server := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		var body map[string]any
		raw, _ := io.ReadAll(r.Body)
		_ = json.Unmarshal(raw, &body)
		batches = append(batches, body)
		w.WriteHeader(status)
	}))
	defer server.Close()

	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()
	client := New(ctx, slog.New(slog.DiscardHandler), egress.Policy{AllowInternal: true}, server.URL, "phc_test")
	timestamp := time.Date(2026, 3, 4, 5, 6, 7, 0, time.UTC)
	newBatch := func() telemetryservice.RangeBatch {
		batch := client.NewRangeBatch()
		batch.Capture(telemetryservice.RangeEvent{
			ID: "5f0c7c0a-1111-5222-8333-444455556666", Name: "Secret Pulled aggregated", DistinctID: "identity-1",
			Properties: map[string]any{"count": 3}, Timestamp: timestamp, Groups: map[string]string{"organization": "org-1"},
		})
		return batch
	}

	if err := newBatch().Send(ctx); err != nil {
		t.Fatal(err)
	}
	event := batches[0]["batch"].([]any)[0].(map[string]any)
	if event["uuid"] != "5f0c7c0a-1111-5222-8333-444455556666" || event["timestamp"] != "2026-03-04T05:06:07Z" ||
		event["properties"].(map[string]any)["$groups"].(map[string]any)["organization"] != "org-1" {
		t.Fatalf("event = %v", event)
	}

	for code, permanent := range map[int]bool{400: true, 413: true, 408: false, 429: false, 503: false} {
		status = code
		var refused *RefusedError
		if err := newBatch().Send(ctx); !errors.As(err, &refused) || refused.Permanent() != permanent {
			t.Errorf("status %d: err = %v, want permanent=%v", code, err, permanent)
		}
	}
}
