//go:build integration

package server

import (
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/wait"
)

func newTestRedis(t *testing.T) redis.UniversalClient {
	t.Helper()
	container, err := testcontainers.GenericContainer(t.Context(), testcontainers.GenericContainerRequest{
		ContainerRequest: testcontainers.ContainerRequest{
			Image: "redis:7-alpine", ExposedPorts: []string{"6379/tcp"},
			WaitingFor: wait.ForLog("Ready to accept connections"),
		},
		Started: true,
	})
	if err != nil {
		t.Fatalf("start redis: %v", err)
	}
	t.Cleanup(func() { _ = testcontainers.TerminateContainer(container) })
	endpoint, err := container.Endpoint(t.Context(), "")
	if err != nil {
		t.Fatalf("redis endpoint: %v", err)
	}
	client := redis.NewClient(&redis.Options{Addr: endpoint})
	t.Cleanup(func() { _ = client.Close() })
	return client
}

func TestTelemetryStreams_AgainstRedis(t *testing.T) {
	client := newTestRedis(t)
	streams := telemetryStreams{client: client}
	const key = "telemetry-aggregated-events:0"

	for _, payload := range []string{"first", "second", "third"} {
		if err := streams.Add(t.Context(), key, payload, 1000, time.Hour); err != nil {
			t.Fatalf("Add(%s): %v", payload, err)
		}
	}

	if ttl := client.TTL(t.Context(), key).Val(); ttl <= 0 || ttl > time.Hour {
		t.Errorf("stream TTL = %v, want up to an hour", ttl)
	}
	if length, err := streams.Len(t.Context(), key); err != nil || length != 3 {
		t.Fatalf("Len = %d, %v; want 3", length, err)
	}

	firstTwo, err := streams.Range(t.Context(), key, "-", "+", 2)
	if err != nil || len(firstTwo) != 2 || firstTwo[0].Payload != "first" || firstTwo[1].Payload != "second" {
		t.Fatalf("Range = %+v, %v; want first and second", firstTwo, err)
	}
	rest, err := streams.Range(t.Context(), key, "("+firstTwo[1].ID, "+", 10)
	if err != nil || len(rest) != 1 || rest[0].Payload != "third" {
		t.Fatalf("Range after second = %+v, %v; want third", rest, err)
	}

	trimmed, err := streams.TrimBefore(t.Context(), key, rest[0].ID)
	if err != nil || trimmed != 2 {
		t.Fatalf("TrimBefore = %d, %v; want 2", trimmed, err)
	}
	left, err := streams.Range(t.Context(), key, "-", "+", 10)
	if err != nil || len(left) != 1 || left[0].Payload != "third" {
		t.Errorf("after trim = %+v, %v; want third only", left, err)
	}

	if missing, err := streams.Range(t.Context(), "telemetry-aggregated-events:missing", "-", "+", 10); err != nil || len(missing) != 0 {
		t.Errorf("Range of a missing stream = %+v, %v; want empty", missing, err)
	}
}

func TestTelemetryRangeState_DeleteItemIfValueOnlyDeletesTheOwnersValue(t *testing.T) {
	client := newTestRedis(t)
	state := telemetryRangeState{client: client}
	const key = "telemetry-range-lock"
	if err := client.Set(t.Context(), key, "owner-a", 0).Err(); err != nil {
		t.Fatal(err)
	}

	if deleted, err := state.DeleteItemIfValue(t.Context(), key, "owner-b"); err != nil || deleted {
		t.Fatalf("DeleteItemIfValue(owner-b) = %v, %v; want false", deleted, err)
	}
	if value := client.Get(t.Context(), key).Val(); value != "owner-a" {
		t.Errorf("value = %q after another owner's delete, want owner-a", value)
	}
	if deleted, err := state.DeleteItemIfValue(t.Context(), key, "owner-a"); err != nil || !deleted {
		t.Fatalf("DeleteItemIfValue(owner-a) = %v, %v; want true", deleted, err)
	}
	if exists := client.Exists(t.Context(), key).Val(); exists != 0 {
		t.Error("the key is still there")
	}
}
