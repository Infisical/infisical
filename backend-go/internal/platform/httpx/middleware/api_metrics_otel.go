package middlewares

import (
	"context"
	"regexp"

	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/metric"
)

// OTelRequestRecorder records requests on the instruments of
// backend/src/server/plugins/api-metrics.ts, with the same meter names,
// instrument names, units and attribute keys, so existing dashboards keep working.
type OTelRequestRecorder struct {
	coreRequests metric.Int64Counter

	// The per-actor instruments; nil when high-cardinality meters are dropped
	// (OTEL_DROP_HIGH_CARDINALITY_METERS).
	latency  metric.Float64Histogram
	requests metric.Int64Counter
	duration metric.Float64Histogram
}

// NewOTelRequestRecorder creates the instruments on provider. The InfisicalCore
// counter has bounded labels and is always recorded; the API and Infisical
// meters carry per-actor labels and are skipped when dropHighCardinality is set.
func NewOTelRequestRecorder(provider metric.MeterProvider, dropHighCardinality bool) (*OTelRequestRecorder, error) {
	recorder := &OTelRequestRecorder{}
	var err error
	recorder.coreRequests, err = provider.Meter("InfisicalCore").Int64Counter("infisical.core.http.request.count",
		metric.WithDescription("API requests with bounded labels. Labels limited to InfisicalCore View allowlist."),
		metric.WithUnit("{request}"))
	if err != nil || dropHighCardinality {
		return recorder, err
	}

	if recorder.latency, err = provider.Meter("API").Float64Histogram("API_latency", metric.WithUnit("ms")); err != nil {
		return nil, err
	}
	infisical := provider.Meter("Infisical")
	recorder.requests, err = infisical.Int64Counter("infisical.http.server.request.count",
		metric.WithDescription("Total number of API requests to Infisical (covers both human users and machine identities)"),
		metric.WithUnit("{request}"))
	if err != nil {
		return nil, err
	}
	recorder.duration, err = infisical.Float64Histogram("infisical.http.server.request.duration",
		metric.WithDescription("API request latency"), metric.WithUnit("s"))
	if err != nil {
		return nil, err
	}
	return recorder, nil
}

var chiParam = regexp.MustCompile(`\{([^}:]+)(:[^}]*)?\}`)

// FastifyRoute renders a chi pattern the way Fastify names the same route
// ("/projects/{projectId}" as "/projects/:projectId"), which is the http.route
// label existing dashboards and alerts filter on.
func FastifyRoute(pattern string) string {
	return chiParam.ReplaceAllString(pattern, ":$1")
}

func (o *OTelRequestRecorder) RecordRequest(ctx context.Context, m *RequestMetric) {
	route := FastifyRoute(m.Route)
	coreRoute := route
	if coreRoute == "" {
		coreRoute = "unknown"
	}
	o.coreRequests.Add(ctx, 1, metric.WithAttributes(
		attribute.String("http.request.method", m.CoreMethod),
		attribute.String("http.route", coreRoute),
		attribute.Int("http.response.status_code", m.Status),
	))
	if o.latency == nil {
		return
	}

	latencyAttrs := []attribute.KeyValue{attribute.String("method", m.Method), attribute.Int("statusCode", m.Status)}
	if route != "" {
		latencyAttrs = append(latencyAttrs, attribute.String("route", route))
	}
	o.latency.Record(ctx, float64(m.Elapsed.Microseconds())/1000, metric.WithAttributes(latencyAttrs...))

	attrs := []attribute.KeyValue{
		attribute.String("http.request.method", m.Method),
		attribute.String("http.route", route),
		attribute.Int("http.response.status_code", m.Status),
	}
	for _, optional := range []struct{ key, value string }{
		{"infisical.organization.id", m.Labels.OrgID},
		{"infisical.organization.name", m.Labels.OrgName},
		{"infisical.user.id", m.Labels.UserID},
		{"infisical.user.email", m.Labels.UserEmail},
		{"infisical.identity.id", m.Labels.IdentityID},
		{"infisical.identity.name", m.Labels.IdentityName},
		{"infisical.auth.method", m.Labels.IdentityAuthMethod},
		{"infisical.project.id", m.Labels.ProjectID},
		{"infisical.project.name", m.Labels.ProjectName},
		{"user_agent.original", m.UserAgent},
		{"client.address", m.IP},
	} {
		if optional.value != "" {
			attrs = append(attrs, attribute.String(optional.key, optional.value))
		}
	}
	set := metric.WithAttributes(attrs...)
	o.requests.Add(ctx, 1, set)
	o.duration.Record(ctx, m.Elapsed.Seconds(), set)
}
