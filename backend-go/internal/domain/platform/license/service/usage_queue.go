package service

import (
	"context"
	"fmt"
	"log/slog"
	"sync"
	"time"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	"github.com/infisical/api/internal/domain/platform/license/models"
)

// backgroundTimeout bounds work done off the request path (plan refresh, usage reconcile).
const backgroundTimeout = 30 * time.Second

// background runs work that outlives the request that started it. Wait blocks until all of it is
// done, so shutdown and tests never leave a goroutine behind.
type background struct {
	wg sync.WaitGroup
}

func (b *background) run(work func(ctx context.Context)) {
	b.wg.Add(1)
	go func() {
		defer b.wg.Done()
		ctx, cancel := context.WithTimeout(context.Background(), backgroundTimeout)
		defer cancel()
		work(ctx)
	}()
}

func (b *background) Wait() { b.wg.Wait() }

// MeteringEvent is one billable fact. The License Server dedups on (EventID, OccurredAt), so keep
// both stable per fact. A count meter ignores Quantity; pass 1.
type MeteringEvent struct {
	EventID    string
	Meter      models.Meter
	Quantity   float64
	OccurredAt time.Time
}

// usageQueue puts usage work on the queue. Nothing here returns an error: the metered write
// already happened, and a lost report is fixed by the next one or by reconcile.
type usageQueue struct {
	logger   *slog.Logger
	jobs     JobQueue
	server   UsageSink
	reports  UsageReportCache
	counters *Counters
	bg       *background
}

func (q *usageQueue) emit(ctx context.Context, orgID string, meter models.Meter) {
	if !q.server.IsEnabled() {
		return
	}
	if err := q.jobs.EnqueueUsageEvent(ctx, UsageEventJob{OrgID: orgID, DimensionKey: meter.Key}); err != nil {
		q.logger.ErrorContext(ctx, fmt.Sprintf("usage-metering: failed to enqueue usage event [orgId=%s] [dimensionKey=%s]", orgID, meter.Key), "error", err)
	}
}

func (q *usageQueue) emitAll(ctx context.Context, orgID string) {
	for _, counter := range q.counters.all() {
		q.emit(ctx, orgID, counter.Meter())
	}
}

// reconcile resends every meter of an org once per interval: reports only go out on metered
// writes, so a lost one would stay wrong until the next write. The worker skips unchanged values.
func (q *usageQueue) reconcile(orgID string) {
	if !q.server.IsEnabled() {
		return
	}
	q.bg.run(func(ctx context.Context) {
		reconciled, err := q.reports.IsReconciled(ctx, orgID)
		if err == nil && !reconciled {
			var acquired bool
			if acquired, err = q.reports.AcquireReconcileMarker(ctx, orgID); err == nil && acquired {
				q.emitAll(ctx, orgID)
			}
		}
		if err != nil {
			q.logger.ErrorContext(ctx, fmt.Sprintf("usage-metering: failed to reconcile org usage [orgId=%s]", orgID), "error", err)
		}
	})
}

// recordMeteringEvents queues one job per dimension, in chunks the License Server accepts. The
// server takes or refuses a request whole, so an unpriced dimension must not take others down.
func (q *usageQueue) recordMeteringEvents(ctx context.Context, orgID string, events []MeteringEvent) {
	if !q.server.IsEnabled() || len(events) == 0 {
		return
	}
	var dimensions []string
	byDimension := map[string][]MeteringEventRecord{}
	for _, event := range events {
		key := event.Meter.Key
		if _, seen := byDimension[key]; !seen {
			dimensions = append(dimensions, key)
		}
		byDimension[key] = append(byDimension[key], MeteringEventRecord{
			EventID: event.EventID, DimensionKey: key, Quantity: event.Quantity,
			OccurredAt: event.OccurredAt.UTC().Format("2006-01-02T15:04:05.000Z"),
		})
	}
	for _, key := range dimensions {
		group := byDimension[key]
		for start := 0; start < len(group); start += licenseserver.MaxUsageEventsPerRequest {
			chunk := group[start:min(start+licenseserver.MaxUsageEventsPerRequest, len(group))]
			if err := q.jobs.EnqueueMeteringEvents(ctx, MeteringEventsJob{OrgID: orgID, Events: chunk}); err != nil {
				q.logger.ErrorContext(ctx, fmt.Sprintf("usage-metering: failed to enqueue metering events [orgId=%s] [dimensionKey=%s] [count=%d]", orgID, key, len(chunk)), "error", err)
			}
		}
	}
}
