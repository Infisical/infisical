package service

import (
	"context"
	"fmt"
	"log/slog"

	"github.com/infisical/api/internal/domain/platform/license/models"
)

// Metering is what a domain calls after a write that moves a meter. Emit, EmitAll,
// RecordMeteringEvents and SyncSeats return nothing: the metered write already happened.
type Metering struct {
	logger   *slog.Logger
	counters *Counters
	queue    *usageQueue
	license  *Service
	orgs     OrgDirectory
}

// RegisterCounter adds a product's counter for one of its count meters. Call it while wiring.
func (m *Metering) RegisterCounter(counter UsageCounter) error { return m.counters.Register(counter) }

// UsageDimensions lists the keys of every meter that has a counter.
func (m *Metering) UsageDimensions() []string {
	counters := m.counters.all()
	keys := make([]string, 0, len(counters))
	for _, counter := range counters {
		keys = append(keys, counter.Meter().Key)
	}
	return keys
}

// CountUsage counts the org on cloud and the whole instance on self-hosted. counted is false when
// nothing counts the meter.
func (m *Metering) CountUsage(ctx context.Context, orgID string, meter models.Meter) (value int, counted bool, err error) {
	counter, ok := m.counters.find(meter)
	if !ok {
		return 0, false, nil
	}
	value, err = counter.Count(ctx, m.license.SeatCountScope(orgID))
	return value, true, err
}

// UsageBreakdown explains a meter's count for the scope as given: the caller decides between an
// org and the whole instance. counted is false when nothing counts the meter.
func (m *Metering) UsageBreakdown(ctx context.Context, meter models.Meter, scope models.UsageScope) (breakdown models.UsageBreakdown, counted bool, err error) {
	counter, ok := m.counters.find(meter)
	if !ok {
		return models.UsageBreakdown{}, false, nil
	}
	breakdown, err = counter.Breakdown(ctx, scope)
	return breakdown, true, err
}

func (m *Metering) Emit(ctx context.Context, orgID string, meter models.Meter) {
	m.queue.emit(ctx, orgID, meter)
}

// EmitAll recounts every registered meter, for a platform write that can move counts it does not
// own (deleting an identity removes its project memberships too).
func (m *Metering) EmitAll(ctx context.Context, orgID string) { m.queue.emitAll(ctx, orgID) }

func (m *Metering) RecordMeteringEvents(ctx context.Context, orgID string, events []MeteringEvent) {
	m.queue.recordMeteringEvents(ctx, orgID, events)
}

// SyncSeats reports the member count and refreshes the plan. Call it after the member change commits.
func (m *Metering) SyncSeats(ctx context.Context, orgID string) {
	rootOrgID, err := resolveRootOrgID(ctx, m.orgs, orgID)
	if err == nil {
		m.queue.emit(ctx, rootOrgID, models.MeterUserIdentities)
		err = m.license.RefreshPlan(ctx, rootOrgID)
	}
	if err != nil {
		m.logger.ErrorContext(ctx, fmt.Sprintf("syncSeats: failed to sync seats [orgId=%s]", orgID), "error", err)
	}
}
