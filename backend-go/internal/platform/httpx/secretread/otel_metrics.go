package secretread

import (
	"context"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

// OTelMetrics records the limits on the InfisicalCore instruments of
// backend/src/lib/telemetry/metrics.ts, with the same names, units and attributes.
type OTelMetrics struct {
	limitExceeded     metric.Int64Counter
	oversizedOrgShare metric.Int64Counter
	readSize          metric.Int64Histogram
	estimateError     metric.Int64Histogram
	orgBudgetUsage    metric.Int64Histogram
	orgBudgetExceeded metric.Int64Histogram
}

var secretCountBuckets = []float64{0, 10, 50, 100, 250, 500, 1000, 2500, 5000, 10_000, 25_000, 50_000, 100_000}

const coreMeter = "InfisicalCore"

func NewOTelMetrics(provider metric.MeterProvider) (*OTelMetrics, error) {
	meter := provider.Meter(coreMeter)
	m := &OTelMetrics{}
	var err error
	if m.limitExceeded, err = meter.Int64Counter("infisical.secret.rate_limit.exceeded.count",
		metric.WithDescription("Secret requests a rate limit bucket refused, or would have refused while the bucket only observes, by bucket, plan and outcome."),
		metric.WithUnit("{request}")); err != nil {
		return nil, err
	}
	if m.oversizedOrgShare, err = meter.Int64Counter("infisical.secret.read_budget.org_share.oversized.count",
		metric.WithDescription("Secret list requests an organization's share of the read budget refused, or would have refused while the limit only observes, that are larger than the whole share, so they run only when their organization holds no other read on the instance, by plan and outcome."),
		metric.WithUnit("{request}")); err != nil {
		return nil, err
	}
	if m.readSize, err = meter.Int64Histogram("infisical.secret.read.size",
		metric.WithDescription("Secrets a list request held in memory, recorded once per request from its last known count, by where its admission estimate came from."),
		metric.WithUnit("{secret}"), metric.WithExplicitBucketBoundaries(secretCountBuckets...)); err != nil {
		return nil, err
	}
	if m.estimateError, err = meter.Int64Histogram("infisical.secret.read.estimate.error",
		metric.WithDescription("Secrets a list request held beyond the estimate it was admitted on, 0 when the estimate covered it, by where the estimate came from."),
		metric.WithUnit("{secret}"), metric.WithExplicitBucketBoundaries(secretCountBuckets...)); err != nil {
		return nil, err
	}
	if m.orgBudgetUsage, err = meter.Int64Histogram("infisical.secret.org_budget.usage",
		metric.WithDescription("Credits an organization has spent from its secret read budget in the current window, recorded after each read that costs credits, by plan."),
		metric.WithUnit("{credit}")); err != nil {
		return nil, err
	}
	if m.orgBudgetExceeded, err = meter.Int64Histogram("infisical.secret.org_budget.exceeded",
		metric.WithDescription("Credits by which the read that spent the last of an organization's secret read budget went past it, recorded once per organization per window, by plan. 0 when the read landed exactly on the budget."),
		metric.WithUnit("{credit}")); err != nil {
		return nil, err
	}
	return m, nil
}

// RegisterGauges reports the read budget's capacity, use and peak use. The peak
// resets on every collection, so only one exporter may read it.
func RegisterGauges(provider metric.MeterProvider, budget *Concurrency) error {
	meter := provider.Meter(coreMeter)
	for _, gauge := range []struct {
		name, description string
		read              func() int
	}{
		{"infisical.secret.read_budget.capacity", "Secrets this instance lets list requests hold in memory at once, computed at boot from the container memory limit, or from the host memory when the container has none.", budget.Capacity},
		{"infisical.secret.read_budget.used", "Secrets held by list requests running on this instance. Above the capacity when a request turned out larger than its estimate, or while the limit only observes and refuses nothing.", budget.Used},
		{"infisical.secret.read_budget.peak_used", "Most secrets held by list requests on this instance at any moment since the previous export, so a burst that fills the budget between exports still shows.", budget.TakePeakUsed},
	} {
		_, err := meter.Int64ObservableGauge(gauge.name, metric.WithDescription(gauge.description), metric.WithUnit("{secret}"),
			metric.WithInt64Callback(func(_ context.Context, observer metric.Int64Observer) error {
				observer.Observe(int64(gauge.read()))
				return nil
			}))
		if err != nil {
			return err
		}
	}
	return nil
}

func planAttr(planSlug string) attribute.KeyValue {
	if planSlug == "" {
		planSlug = "none"
	}
	return attribute.String("plan.slug", planSlug)
}

func (m *OTelMetrics) LimitExceeded(bucket Bucket, outcome Outcome, planSlug string) {
	m.limitExceeded.Add(context.Background(), 1, metric.WithAttributes(
		attribute.String("rate_limit.bucket", string(bucket)), attribute.String("outcome", string(outcome)), planAttr(planSlug)))
}

func (m *OTelMetrics) OversizedOrgShare(outcome Outcome, planSlug string) {
	m.oversizedOrgShare.Add(context.Background(), 1, metric.WithAttributes(
		attribute.String("outcome", string(outcome)), planAttr(planSlug)))
}

func (m *OTelMetrics) ReadSize(secretCount, estimate int, source EstimateSource) {
	attrs := metric.WithAttributes(attribute.String("estimate.source", string(source)))
	m.readSize.Record(context.Background(), int64(secretCount), attrs)
	m.estimateError.Record(context.Background(), int64(max(0, secretCount-estimate)), attrs)
}

func (m *OTelMetrics) OrgBudgetUsage(usedCredits int64, planSlug string) {
	m.orgBudgetUsage.Record(context.Background(), usedCredits, metric.WithAttributes(planAttr(planSlug)))
}

func (m *OTelMetrics) OrgBudgetExceeded(exceededCredits int64, planSlug string) {
	m.orgBudgetExceeded.Record(context.Background(), exceededCredits, metric.WithAttributes(planAttr(planSlug)))
}
