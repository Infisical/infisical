package server

import (
	"context"

	"go.opentelemetry.io/otel"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"

	rotationmodels "github.com/infisical/api/internal/domain/secretsmanager/secretrotation/models"
)

// rotationMetrics records the secret rotation instruments of backend/src/lib/telemetry/metrics.ts on
// the InfisicalCore meter, with the same names, units and attributes. The global MeterProvider is a
// no-op until telemetry is enabled, as isTelemetryEnabled gates the TS recorder.
type rotationMetrics struct {
	outcome      metric.Int64Counter
	statusChange metric.Int64Counter
}

func newRotationMetrics() *rotationMetrics {
	meter := otel.GetMeterProvider().Meter("InfisicalCore")
	// Instrument creation only fails on an invalid name; the names here are fixed.
	outcome, _ := meter.Int64Counter("infisical.secret_rotation.outcome.count",
		metric.WithDescription("Secret rotation attempts by type and outcome. A failure with attempts.exhausted=false is an intermediate retry; a finished rotation is a success or a failure with attempts.exhausted=true."),
		metric.WithUnit("{attempt}"))
	statusChange, _ := meter.Int64Counter("infisical.secret_rotation.status_change.count",
		metric.WithDescription("Secret rotations whose finished result flipped between healthy and failed, by type. Counts distinct configs breaking without a per-config label."),
		metric.WithUnit("{change}"))
	return &rotationMetrics{outcome: outcome, statusChange: statusChange}
}

func (m *rotationMetrics) RecordOutcome(ctx context.Context, t rotationmodels.Type, success, attemptsExhausted bool) {
	outcome := "failure"
	if success {
		outcome = "success"
	}
	exhausted := "false"
	if attemptsExhausted {
		exhausted = "true"
	}
	m.outcome.Add(ctx, 1, metric.WithAttributes(
		attribute.String("type", string(t)), attribute.String("outcome", outcome), attribute.String("attempts.exhausted", exhausted)))
}

func (m *rotationMetrics) RecordStatusChange(ctx context.Context, t rotationmodels.Type, newStatus string) {
	m.statusChange.Add(ctx, 1, metric.WithAttributes(attribute.String("type", string(t)), attribute.String("new_status", newStatus)))
}
