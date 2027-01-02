package workerheartbeat_test

import (
	"bytes"
	"context"
	"log/slog"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/alicebob/miniredis/v2"
	"github.com/redis/go-redis/v9"
	"github.com/stretchr/testify/require"

	"github.com/infisical/api/internal/platform/runmode"
	"github.com/infisical/api/internal/platform/workerheartbeat"
)

type syncBuffer struct {
	mu  sync.Mutex
	buf bytes.Buffer
}

func (b *syncBuffer) Write(p []byte) (int, error) {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.Write(p)
}

func (b *syncBuffer) String() string {
	b.mu.Lock()
	defer b.mu.Unlock()
	return b.buf.String()
}

type fixture struct {
	server *miniredis.Miniredis
	client *redis.Client
	logs   *syncBuffer
}

func newFixture(t *testing.T) *fixture {
	t.Helper()
	server := miniredis.RunT(t)
	client := redis.NewClient(&redis.Options{Addr: server.Addr()})
	t.Cleanup(func() { _ = client.Close() })
	return &fixture{server: server, client: client, logs: &syncBuffer{}}
}

func (f *fixture) heartbeat(t *testing.T) *workerheartbeat.Heartbeat {
	t.Helper()
	h := workerheartbeat.New(slog.New(slog.NewTextHandler(f.logs, nil)), f.client, workerheartbeat.Intervals{
		Report: 20 * time.Millisecond, Monitor: 30 * time.Millisecond, MonitorInitialDelay: 40 * time.Millisecond,
	})
	t.Cleanup(func() { h.Stop(context.Background()) })
	return h
}

const missing = "instances detected. Background jobs"

func TestStartReporting_ShowsUpAsActiveAndStopClearsIt(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	h := f.heartbeat(t)

	h.StartReporting(ctx, runmode.GeneralWorkers)
	ids, err := h.ActiveInstanceIDs(ctx, runmode.GeneralWorkers)
	require.NoError(t, err)
	require.Len(t, ids, 1)
	require.True(t, f.server.Exists("worker-heartbeat:{general-workers}:"+ids[0]))

	h.Stop(ctx)
	ids, err = h.ActiveInstanceIDs(ctx, runmode.GeneralWorkers)
	require.NoError(t, err)
	require.Empty(t, ids)
	require.Empty(t, f.server.Keys())
}

func TestStartReporting_EachInstanceIsCountedSeparately(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	first, second := f.heartbeat(t), f.heartbeat(t)
	first.StartReporting(ctx, runmode.GeneralWorkers)
	second.StartReporting(ctx, runmode.GeneralWorkers)

	ids, err := first.ActiveInstanceIDs(ctx, runmode.GeneralWorkers)
	require.NoError(t, err)
	require.Len(t, ids, 2)
}

func TestStartMonitoring_WaitsTheInitialDelayThenComplainsWhenNoWorkerReports(t *testing.T) {
	f := newFixture(t)
	h := f.heartbeat(t)
	h.StartMonitoring(runmode.GeneralWorkers)

	time.Sleep(15 * time.Millisecond)
	require.NotContains(t, f.logs.String(), missing)
	require.Eventually(t, func() bool { return strings.Contains(f.logs.String(), missing) }, 2*time.Second, 5*time.Millisecond)
	require.Contains(t, f.logs.String(), `Add \"general-workers\" to the \"INFISICAL_RUN_MODES\" environment variable`)
}

func TestStartMonitoring_QuietWhileAWorkerReportsAndAnotherFleetDoesNotMaskIt(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	worker := f.heartbeat(t)
	worker.StartReporting(ctx, runmode.GeneralWorkers)
	api := f.heartbeat(t)
	api.StartMonitoring(runmode.GeneralWorkers)

	time.Sleep(150 * time.Millisecond)
	require.NotContains(t, f.logs.String(), missing)

	api.StartMonitoring(runmode.SecretScanning)
	require.Eventually(t, func() bool {
		return strings.Contains(f.logs.String(), `no \"secret-scanning\" instances detected`)
	}, 2*time.Second, 5*time.Millisecond)
	require.NotContains(t, f.logs.String(), `no \"general-workers\" instances detected`)

	worker.Stop(ctx)
	require.Eventually(t, func() bool {
		return strings.Contains(f.logs.String(), `no \"general-workers\" instances detected`)
	}, 2*time.Second, 5*time.Millisecond)
}

func TestActiveInstanceIDs_IgnoresACrashedWorkerPastItsDeadline(t *testing.T) {
	f := newFixture(t)
	ctx := context.Background()
	stale := float64(time.Now().Add(-time.Second).UnixMilli())
	require.NoError(t, f.client.ZAdd(ctx, "worker-heartbeat:{general-workers}", redis.Z{Score: stale, Member: "crashed"}).Err())

	h := f.heartbeat(t)
	ids, err := h.ActiveInstanceIDs(ctx, runmode.GeneralWorkers)
	require.NoError(t, err)
	require.Empty(t, ids)

	h.StartReporting(ctx, runmode.GeneralWorkers)
	members, err := f.client.ZRange(ctx, "worker-heartbeat:{general-workers}", 0, -1).Result()
	require.NoError(t, err)
	require.Len(t, members, 1, "reporting prunes entries past their deadline")
}

func TestMonitoring_AFailingRedisIsLoggedNotFatal(t *testing.T) {
	f := newFixture(t)
	h := f.heartbeat(t)
	f.server.Close()
	h.StartReporting(context.Background(), runmode.GeneralWorkers)
	h.StartMonitoring(runmode.GeneralWorkers)
	require.Eventually(t, func() bool {
		logs := f.logs.String()
		return strings.Contains(logs, "failed to report") && strings.Contains(logs, "failed to check for")
	}, 5*time.Second, 10*time.Millisecond)
}
