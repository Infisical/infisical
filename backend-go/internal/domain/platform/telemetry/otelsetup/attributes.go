package otelsetup

const (
	// CoreMeterName is the meter every bounded-cardinality Infisical metric is recorded on.
	CoreMeterName = "InfisicalCore"
	// HTTPMeterName is the meter the HTTP server and client duration metrics are recorded on. It
	// keeps the Node instrumentation's name so existing dashboards and collector rules still match.
	HTTPMeterName = "@opentelemetry/instrumentation-http"

	// cardinalityLimit is the series ceiling per instrument.
	cardinalityLimit = 2000
)

// An attribute outside these lists is dropped before aggregation, so a new label cannot multiply
// the series an operator pays for without being added here first.
var coreMeterAttributes = []string{
	"http.request.method", "http.route", "http.response.status_code",
	"infisical.auth.method", "infisical.auth.result",
	"queue.name", "queue.state", "job.name", "error.type", "outcome", "attempts.exhausted",
	"audit_log.event_type", "audit_log.actor_type", "audit_log.backend", "audit_log.drop_reason",
	"product_analytics.event_type", "product_analytics.drop_reason",
	"audit_log_stream.provider", "audit_log_stream.id",
	"event_outbox.consumer", "event_outbox.status", "event_outbox.event_type", "event_outbox.reject_reason",
	"scim.operation", "sso.provider", "sso.action",
	"email_dispatch.purpose", "email_dispatch.mailbox_provider", "email_dispatch.address_form",
	"email_dispatch.outcome", "email_dispatch.dimension",
	"db.pool.state", "pool.max", "legacy_key.operation", "legacy_key.surface",
	"cache.result", "cache.if_none_match", "cache.etag_miss_reason",
	"ocsp.status", "ocsp.cert_status", "ocsp.cache", "ocsp.shed_reason",
	"rate_limit.bucket",
	"mcp.method", "mcp.refusal_reason", "mcp.masking_outcome", "mcp.masking_restart_reason",
	"size_limit.name", "estimate.source", "plan.slug",
	"provider", "destination", "type", "operation", "new_status", "trigger",
	"service.version", "git.commit.sha", "node.version",
}

var httpMeterAttributes = []string{
	"http.request.method", "http.response.status_code", "http.route", "error.type",
	"http.method", "http.status_code", "http.flavor", "http.scheme",
}

// highCardinalityMeterNames label by org, project or identity; OTEL_DROP_HIGH_CARDINALITY_METERS drops them.
var highCardinalityMeterNames = []string{"Infisical", "API", "SecretSyncs", "PkiSyncs", "Integrations"}
