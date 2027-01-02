// Package workerheartbeat tracks which worker fleets are alive, so an
// API-only deployment can tell the operator when nothing consumes its queues.
//
// Each reporting instance keeps a member in a per-fleet sorted set scored by
// its heartbeat deadline, plus a payload key with the same TTL. Readers count
// only members whose deadline has not passed, so a dead instance drops out on
// its own. Keys and scripts match the TS backend (src/lib/worker-heartbeat).
package workerheartbeat

import (
	"context"
	"encoding/json"
	"fmt"
	"log/slog"
	"strconv"
	"sync"
	"time"

	"github.com/google/uuid"
	"github.com/redis/go-redis/v9"
)

const heartbeatTTL = 5 * time.Minute // tolerates several missed 60s beats

const upsertScript = `
  redis.call('SET', KEYS[2], ARGV[2], 'EX', ARGV[3])
  redis.call('ZADD', KEYS[1], ARGV[4], ARGV[1])
  redis.call('ZREMRANGEBYSCORE', KEYS[1], '-inf', ARGV[5])
  local current = redis.call('TTL', KEYS[1])
  local wanted = tonumber(ARGV[3])
  if current < 0 or current < wanted then
    redis.call('EXPIRE', KEYS[1], wanted)
  end
  return 1
`

const deleteScript = `
  redis.call('ZREM', KEYS[1], ARGV[1])
  redis.call('DEL', KEYS[2])
  if redis.call('ZCARD', KEYS[1]) == 0 then
    redis.call('DEL', KEYS[1])
  end
  return 1
`

// Intervals tune the timers; zero fields take the defaults (report every
// minute, check every five minutes after a one-minute delay).
type Intervals struct {
	Report              time.Duration
	Monitor             time.Duration
	MonitorInitialDelay time.Duration
}

type Heartbeat struct {
	logger     *slog.Logger
	redis      redis.UniversalClient
	intervals  Intervals
	instanceID string

	mu        sync.Mutex
	reported  []string
	monitored []string
	stop      chan struct{}
	loops     sync.WaitGroup
	reporting bool
	watching  bool
}

func New(logger *slog.Logger, redisClient redis.UniversalClient, intervals Intervals) *Heartbeat {
	if intervals.Report == 0 {
		intervals.Report = time.Minute
	}
	if intervals.Monitor == 0 {
		intervals.Monitor = 5 * time.Minute
	}
	if intervals.MonitorInitialDelay == 0 {
		intervals.MonitorInitialDelay = time.Minute
	}
	return &Heartbeat{
		logger: logger, redis: redisClient, intervals: intervals,
		instanceID: uuid.NewString(), stop: make(chan struct{}),
	}
}

func indexKey(workerType string) string { return "worker-heartbeat:{" + workerType + "}" }

func (h *Heartbeat) itemKey(workerType string) string {
	return indexKey(workerType) + ":" + h.instanceID
}

func (h *Heartbeat) report(ctx context.Context, workerType string) error {
	now := time.Now()
	payload, err := json.Marshal(map[string]string{
		"instanceId": h.instanceID, "reportedAt": now.UTC().Format("2006-01-02T15:04:05.000Z"),
	})
	if err != nil {
		return err
	}
	return h.redis.Eval(ctx, upsertScript, []string{indexKey(workerType), h.itemKey(workerType)},
		h.instanceID, string(payload), int64(heartbeatTTL.Seconds()), now.Add(heartbeatTTL).UnixMilli(), now.UnixMilli()).Err()
}

func (h *Heartbeat) reportAll(ctx context.Context) {
	for _, workerType := range h.types(&h.reported) {
		if err := h.report(ctx, workerType); err != nil {
			h.logger.ErrorContext(ctx, fmt.Sprintf("worker heartbeat: failed to report %q heartbeat", workerType), slog.Any("err", err))
		}
	}
}

func (h *Heartbeat) types(list *[]string) []string {
	h.mu.Lock()
	defer h.mu.Unlock()
	return append([]string(nil), *list...)
}

// ActiveInstanceIDs lists the instances of workerType whose heartbeat deadline has not passed.
func (h *Heartbeat) ActiveInstanceIDs(ctx context.Context, workerType string) ([]string, error) {
	ids, err := h.redis.ZRangeByScore(ctx, indexKey(workerType), &redis.ZRangeBy{
		Min: strconv.FormatInt(time.Now().UnixMilli(), 10), Max: "+inf",
	}).Result()
	if err != nil {
		return nil, fmt.Errorf("worker heartbeat: listing %q instances: %w", workerType, err)
	}
	return ids, nil
}

func (h *Heartbeat) checkAll(ctx context.Context) {
	for _, workerType := range h.types(&h.monitored) {
		ids, err := h.ActiveInstanceIDs(ctx, workerType)
		if err != nil {
			h.logger.ErrorContext(ctx, fmt.Sprintf("worker heartbeat: failed to check for %q instances", workerType), slog.Any("err", err))
			continue
		}
		if len(ids) == 0 {
			h.logger.ErrorContext(ctx, MissingWorkerMessage(workerType))
		}
	}
}

// MissingWorkerMessage is what monitoring logs when no instance of workerType reports.
func MissingWorkerMessage(workerType string) string {
	return fmt.Sprintf(`no %q instances detected. Background jobs (secret syncs, rotations, and others) will be queued but never executed. Add %q to the "INFISICAL_RUN_MODES" environment variable of this instance, or deploy a separate instance with that run mode.`, workerType, workerType)
}

// StartReporting marks this instance as a live member of workerType. Call once per fleet it consumes.
func (h *Heartbeat) StartReporting(ctx context.Context, workerType string) {
	h.mu.Lock()
	h.reported = append(h.reported, workerType)
	first := !h.reporting
	h.reporting = true
	h.mu.Unlock()

	h.reportAll(ctx)
	if !first {
		return
	}
	h.loops.Go(func() {
		ticker := time.NewTicker(h.intervals.Report)
		defer ticker.Stop()
		for {
			select {
			case <-h.stop:
				return
			case <-ticker.C:
				h.reportAll(context.Background())
			}
		}
	})
}

// StartMonitoring logs an error whenever no instance of workerType reports. It
// only observes: a deployment missing its workers still serves API traffic.
func (h *Heartbeat) StartMonitoring(workerType string) {
	h.mu.Lock()
	h.monitored = append(h.monitored, workerType)
	first := !h.watching
	h.watching = true
	h.mu.Unlock()
	if !first {
		return
	}
	h.loops.Go(func() {
		select {
		case <-h.stop:
			return
		case <-time.After(h.intervals.MonitorInitialDelay):
		}
		h.checkAll(context.Background())
		ticker := time.NewTicker(h.intervals.Monitor)
		defer ticker.Stop()
		for {
			select {
			case <-h.stop:
				return
			case <-ticker.C:
				h.checkAll(context.Background())
			}
		}
	})
}

// Stop ends the timers and clears this instance's heartbeats, so a graceful
// shutdown is visible immediately.
func (h *Heartbeat) Stop(ctx context.Context) {
	h.mu.Lock()
	select {
	case <-h.stop:
	default:
		close(h.stop)
	}
	h.mu.Unlock()
	h.loops.Wait()

	for _, workerType := range h.types(&h.reported) {
		err := h.redis.Eval(ctx, deleteScript, []string{indexKey(workerType), h.itemKey(workerType)}, h.instanceID).Err()
		if err != nil {
			h.logger.ErrorContext(ctx, fmt.Sprintf("worker heartbeat: failed to clear %q heartbeat", workerType), slog.Any("err", err))
		}
	}
	h.mu.Lock()
	h.reported, h.monitored = nil, nil
	h.mu.Unlock()
}
