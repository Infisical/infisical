// Package metrics records the event outbox's OpenTelemetry instruments.
package metrics

import (
	"context"
	"sync"
	"time"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	"github.com/infisical/api/internal/domain/platform/events/models"
	"github.com/infisical/api/internal/domain/platform/events/store"
)

// meterName is the meter the TypeScript backend records under.
const meterName = "InfisicalCore"

// Otel records through the global meter provider, which drops measurements
// until telemetry installs an exporter. Nothing is recorded when it is disabled.
type Otel struct {
	enabled   bool
	rejected  metric.Int64Counter
	lag       metric.Float64Histogram
	exhausted metric.Int64Counter

	mu            sync.Mutex
	oldestPending []store.PendingAge
	gauge         metric.Registration
}

func NewOtel(enabled bool) (*Otel, error) {
	meter := otel.Meter(meterName)
	rejected, err := meter.Int64Counter("infisical.event_outbox.rejected.count",
		metric.WithDescription("Events the outbox refused because the emit site built a bad one, by event type and reason. The emit fails, so the business write the event belongs to fails with it. Alarm on any occurrence: it is a bug at the emit site."),
		metric.WithUnit("{event}"))
	if err != nil {
		return nil, err
	}
	lag, err := meter.Float64Histogram("infisical.event_outbox.lag",
		metric.WithDescription("Seconds from an event occurring to the outbox reaching a terminal result for it. Tracks the relay interval plus delivery time; a p99 far above the interval means delivery, not discovery, is the bottleneck."),
		metric.WithUnit("s"))
	if err != nil {
		return nil, err
	}
	exhausted, err := meter.Int64Counter("infisical.event_outbox.exhausted.count",
		metric.WithDescription("Outbox events abandoned after exhausting their attempts. Every one of these is a notification the customer configured and did not receive, so alarm on any sustained rate."),
		metric.WithUnit("{event}"))
	if err != nil {
		return nil, err
	}
	return &Otel{enabled: enabled, rejected: rejected, lag: lag, exhausted: exhausted}, nil
}

func (o *Otel) Enabled() bool { return o.enabled }

func (o *Otel) RecordRejected(eventType string, reason models.RejectionReason, consumer string) {
	if !o.enabled {
		return
	}
	attrs := []attribute.KeyValue{
		attribute.String("event_outbox.event_type", eventType),
		attribute.String("event_outbox.reject_reason", string(reason)),
	}
	if consumer != "" {
		attrs = append(attrs, attribute.String("event_outbox.consumer", consumer))
	}
	o.rejected.Add(context.Background(), 1, metric.WithAttributes(attrs...))
}

func (o *Otel) RecordLag(consumer string, status models.Status, lag time.Duration) {
	if !o.enabled {
		return
	}
	o.lag.Record(context.Background(), lag.Seconds(), metric.WithAttributes(
		attribute.String("event_outbox.consumer", consumer), attribute.String("event_outbox.status", string(status))))
}

func (o *Otel) RecordExhausted(consumer string, count int) {
	if !o.enabled {
		return
	}
	o.exhausted.Add(context.Background(), int64(count), metric.WithAttributes(attribute.String("event_outbox.consumer", consumer)))
}

// RecordOldestPending keeps the ages the gauge reports until the next relay tick.
func (o *Otel) RecordOldestPending(ages []store.PendingAge) {
	o.mu.Lock()
	defer o.mu.Unlock()
	o.oldestPending = ages
}

// RegisterOldestPendingGauge is for the relay process only: nothing else refreshes the ages.
func (o *Otel) RegisterOldestPendingGauge() error {
	meter := otel.Meter(meterName)
	gauge, err := meter.Float64ObservableGauge("infisical.event_outbox.oldest_pending_age",
		metric.WithDescription("Age in seconds of the oldest undelivered outbox event, by consumer. Alarm when this exceeds a small multiple of the relay interval: it means events are being recorded but not delivered."),
		metric.WithUnit("s"))
	if err != nil {
		return err
	}
	registration, err := meter.RegisterCallback(func(_ context.Context, observer metric.Observer) error {
		if !o.enabled {
			return nil
		}
		o.mu.Lock()
		defer o.mu.Unlock()
		for _, pending := range o.oldestPending {
			observer.ObserveFloat64(gauge, pending.Age.Seconds(), metric.WithAttributes(attribute.String("event_outbox.consumer", pending.Consumer)))
		}
		return nil
	}, gauge)
	if err != nil {
		return err
	}
	o.mu.Lock()
	defer o.mu.Unlock()
	o.gauge = registration
	return nil
}

// Close stops the gauge.
func (o *Otel) Close() error {
	o.mu.Lock()
	gauge := o.gauge
	o.gauge = nil
	o.mu.Unlock()
	if gauge == nil {
		return nil
	}
	return gauge.Unregister()
}
