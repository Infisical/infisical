package service

import (
	"context"
	"fmt"
	"log/slog"
	"time"

	"github.com/infisical/api/internal/domain/platform/license/licenseserver"
	"github.com/infisical/api/internal/domain/platform/license/models"
)

// Reporter is the usage queue's worker. An error from a handler means "retry the job".
type Reporter struct {
	logger   *slog.Logger
	counters *Counters
	reports  UsageReportCache
	queue    *usageQueue
	license  *Service
	server   UsageSink
	orgs     OrgDirectory
}

// HandleUsageEvent counts one meter and sends it when it changed. Unpaid cloud orgs are skipped:
// they have no license on the server. The observation time is taken at count time, not enqueue
// time: a retry recounts, and a new count sent with the old time would be dropped as a duplicate.
// A no-license or not-priced answer is final: no retry, nothing recorded.
func (r *Reporter) HandleUsageEvent(ctx context.Context, job UsageEventJob) error {
	if !r.server.CanReportUsage() {
		return nil
	}
	cloud := r.license.InstanceEntitlements().IsCloud()
	if cloud && !r.license.GetPlan(ctx, job.OrgID).IsPaid() {
		return nil
	}
	meter, known := models.MeterFromKey(job.DimensionKey)
	counter, counted := r.counters.find(meter)
	if !known || !counted {
		r.logger.WarnContext(ctx, fmt.Sprintf("usage-metering: unknown metered feature, dropping event [dimensionKey=%s]", job.DimensionKey))
		return nil
	}

	reportOrgID, scope, err := r.reportTarget(ctx, cloud, job.OrgID, meter)
	if err == nil {
		err = r.reportCount(ctx, counter, reportOrgID, scope)
	}
	if err != nil {
		r.logger.ErrorContext(ctx, fmt.Sprintf("usage-event-queue: failed to handle usage event [orgId=%s] [dimensionKey=%s]", reportOrgID, job.DimensionKey), "error", err)
		return err
	}
	return nil
}

func (r *Reporter) reportCount(ctx context.Context, counter UsageCounter, reportOrgID string, scope models.UsageScope) error {
	key := counter.Meter().Key
	value, err := counter.Count(ctx, scope)
	if err != nil {
		return err
	}
	observedAt := time.Now()
	last, err := r.reports.LastReported(ctx, reportOrgID, key)
	if err != nil {
		return err
	}
	if last != nil && *last == value {
		return nil
	}
	outcome, err := r.server.ReportSnapshot(ctx, reportOrgID, licenseserver.UsageSnapshot{
		DimensionKey: key, Value: value, ObservedAt: observedAt, Source: r.source(),
	})
	if err != nil {
		return err
	}
	switch outcome {
	case licenseserver.SnapshotNoLicense:
		r.logger.InfoContext(ctx, fmt.Sprintf("usage-event-queue: license not found, skipping [orgId=%s] [dimensionKey=%s]", reportOrgID, key))
		return nil
	case licenseserver.SnapshotNotPriced:
		r.logger.InfoContext(ctx, fmt.Sprintf("usage-event-queue: dimension not priced on this license, skipping [orgId=%s] [dimensionKey=%s]", reportOrgID, key))
		return nil
	case licenseserver.SnapshotReported:
		r.logger.InfoContext(ctx, fmt.Sprintf("usage-event-queue: reported usage event [orgId=%s] [dimensionKey=%s] [value=%d]", reportOrgID, key, value))
		return r.reports.RecordReported(ctx, reportOrgID, key, value)
	default:
		return fmt.Errorf("license: unknown snapshot outcome %q", outcome)
	}
}

// HandleMeteringEvents sends one job's events. There is no paid-plan check here: during an outage
// the plan can be the free plan, and these events are never resent.
func (r *Reporter) HandleMeteringEvents(ctx context.Context, job MeteringEventsJob) error {
	if !r.server.CanReportUsage() || len(job.Events) == 0 {
		return nil
	}
	// A job holds one dimension, so its first event names the meter.
	meter, _ := models.MeterFromKey(job.Events[0].DimensionKey)
	reportOrgID, _, err := r.reportTarget(ctx, r.license.InstanceEntitlements().IsCloud(), job.OrgID, meter)
	if err != nil {
		r.logger.ErrorContext(ctx, fmt.Sprintf("usage-event-queue: failed to report metering events [orgId=%s] [reportOrgId=%s]", job.OrgID, reportOrgID), "error", err)
		return err
	}
	events := make([]licenseserver.MeteringEvent, 0, len(job.Events))
	for _, event := range job.Events {
		events = append(events, licenseserver.MeteringEvent{
			EventID: event.EventID, DimensionKey: event.DimensionKey, Quantity: event.Quantity, OccurredAt: event.OccurredAt,
		})
	}
	outcome, err := r.server.ReportEvents(ctx, reportOrgID, events, r.source())
	if err != nil {
		r.logger.ErrorContext(ctx, fmt.Sprintf("usage-event-queue: failed to report metering events [orgId=%s] [reportOrgId=%s]", job.OrgID, reportOrgID), "error", err)
		return err
	}
	if outcome.Rejected {
		// Expected for an org whose plan does not price the meter.
		r.logger.InfoContext(ctx, fmt.Sprintf("usage-event-queue: metering events rejected, dropping [orgId=%s] [count=%d] [reason=%s]", reportOrgID, len(events), outcome.Reason))
		return nil
	}
	r.logger.InfoContext(ctx, fmt.Sprintf("usage-event-queue: reported metering events [orgId=%s] [count=%d] [deduped=%d]", reportOrgID, outcome.Accepted+outcome.Deduped, outcome.Deduped))
	return nil
}

// FlushInstanceUsage is the self-hosted daily backstop on top of event-driven reports: it emits
// each meter once for the whole instance, and the worker skips unchanged ones.
func (r *Reporter) FlushInstanceUsage(ctx context.Context) {
	if !r.server.CanReportUsage() {
		return
	}
	r.queue.emitAll(ctx, licenseserver.SelfHostedLicenseOrgID)
}

// reportTarget picks the org a report is filed under and what to count. Self-hosted reports the
// whole instance once; on cloud a meter scoped to the org tree reports at the root.
func (r *Reporter) reportTarget(ctx context.Context, cloud bool, orgID string, meter models.Meter) (string, models.UsageScope, error) {
	if !cloud {
		return licenseserver.SelfHostedLicenseOrgID, models.WholeInstance(), nil
	}
	reportOrgID := orgID
	if meter.Scope == models.MeterScopeOrgTree {
		rootOrgID, err := resolveRootOrgID(ctx, r.orgs, orgID)
		if err != nil {
			return orgID, models.UsageScope{}, err
		}
		reportOrgID = rootOrgID
	}
	return reportOrgID, models.OrgUsage(reportOrgID), nil
}

func (r *Reporter) source() licenseserver.UsageSource {
	if r.license.InstanceEntitlements().IsCloud() {
		return licenseserver.UsageSourceCloud
	}
	return licenseserver.UsageSourceSelfHosted
}
