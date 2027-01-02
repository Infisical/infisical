// Package metrics records the backend's OpenTelemetry metrics on the "InfisicalCore" meter.
//
// Instruments come from the global meter provider, so they record nothing until the process
// installs one.
package metrics

import (
	"context"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	"github.com/infisical/api/internal/domain/platform/telemetry/otelsetup"
	telemetryservice "github.com/infisical/api/internal/domain/platform/telemetry/service"
)

const meterName = otelsetup.CoreMeterName

// ProductAnalytics reports the limits of the aggregated product analytics buffer, labelled by
// event type only.
type ProductAnalytics struct {
	enabled   bool
	published metric.Int64Counter
	dropped   metric.Int64Counter
	backlog   metric.Int64Histogram
}

// NewProductAnalytics builds the instruments; enabled is whether this instance exports metrics.
func NewProductAnalytics(enabled bool) (*ProductAnalytics, error) {
	meter := otel.Meter(meterName)
	published, err := meter.Int64Counter("infisical.product_analytics.published.count",
		metric.WithDescription("Buffered product analytics events drained from Redis and published to PostHog, by event type."),
		metric.WithUnit("{event}"))
	if err != nil {
		return nil, err
	}
	dropped, err := meter.Int64Counter("infisical.product_analytics.dropped.count",
		metric.WithDescription("Buffered product analytics events dropped before reaching PostHog, by event type and reason. Occasional retention drops are tolerable; a sustained rate means the drain is not keeping up and the limits need tweaking."),
		metric.WithUnit("{event}"))
	if err != nil {
		return nil, err
	}
	backlog, err := meter.Int64Histogram("infisical.product_analytics.shard.backlog",
		metric.WithDescription("Entries left in a shard after its drain, by event type. Zero on a healthy run: a backlog that persists across runs is what precedes retention drops and, near the 100k MAXLEN, silent write-path eviction."),
		metric.WithUnit("{entry}"))
	if err != nil {
		return nil, err
	}
	return &ProductAnalytics{enabled: enabled, published: published, dropped: dropped, backlog: backlog}, nil
}

func (m *ProductAnalytics) Enabled() bool { return m.enabled }

func (m *ProductAnalytics) ProductAnalyticsPublished(ctx context.Context, eventType string, count int) {
	if !m.enabled || count == 0 {
		return
	}
	m.published.Add(ctx, int64(count), metric.WithAttributes(attribute.String("product_analytics.event_type", eventType)))
}

func (m *ProductAnalytics) ProductAnalyticsDropped(ctx context.Context, eventType string, reason telemetryservice.DropReason, count int) {
	if !m.enabled || count == 0 {
		return
	}
	m.dropped.Add(ctx, int64(count), metric.WithAttributes(
		attribute.String("product_analytics.event_type", eventType),
		attribute.String("product_analytics.drop_reason", string(reason)),
	))
}

func (m *ProductAnalytics) ProductAnalyticsBacklog(ctx context.Context, eventType string, backlog int64) {
	if !m.enabled {
		return
	}
	m.backlog.Record(ctx, backlog, metric.WithAttributes(attribute.String("product_analytics.event_type", eventType)))
}
