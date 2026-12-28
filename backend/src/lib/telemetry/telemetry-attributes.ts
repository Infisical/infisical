import { DiagLogLevel } from "@opentelemetry/api";

// Allowlist for the "InfisicalCore" meter. Any attribute not listed is dropped by the SDK View.
// Per-tenant/per-actor ids (org id, user id/email, identity id, ip, user agent, reqId) and free-form
// values (environment slug) are excluded on purpose: they scale series with customer count. Use audit logs.
export const INFISICAL_CORE_METER_ATTRIBUTES = [
  // http.route must be the parameterized template (req.routeOptions.url), not the raw path.
  "http.request.method",
  "http.route",
  "http.response.status_code",
  // Bounded enums
  "infisical.auth.method",
  "infisical.auth.result",
  "queue.name",
  "queue.state",
  "job.name",
  "error.type",
  "outcome",
  "attempts.exhausted",
  "audit_log.event_type",
  "audit_log.actor_type",
  "audit_log.backend",
  "audit_log.drop_reason",
  "product_analytics.event_type",
  "product_analytics.drop_reason",
  "audit_log_stream.provider",
  "audit_log_stream.id",
  "event_outbox.consumer",
  "event_outbox.status",
  "event_outbox.event_type",
  "event_outbox.reject_reason",
  "scim.operation",
  "sso.provider",
  "sso.action",
  "email_dispatch.purpose",
  "email_dispatch.mailbox_provider",
  "email_dispatch.address_form",
  "email_dispatch.outcome",
  "email_dispatch.dimension",
  "db.pool.state",
  "pool.max",
  // Closed enums on infisical.legacy_root_key.usage; per-project attribution is in logs, not here.
  "legacy_key.operation",
  "legacy_key.surface",
  "cache.result",
  "cache.if_none_match",
  "cache.etag_miss_reason",
  "ocsp.status",
  "ocsp.cert_status",
  "ocsp.cache",
  "ocsp.shed_reason",
  "rate_limit.bucket",
  // The managed MCP gateway's closed enums: the MCP method (six values) and why a request was refused.
  "mcp.method",
  "mcp.refusal_reason",
  // The managed MCP gateway's masking child process: how a masking job ended and why the child was replaced.
  "mcp.masking_outcome",
  "mcp.masking_restart_reason",
  // Which secret size limit a write went over: value or folder.
  "size_limit.name",
  "estimate.source",
  // The license plan's slug: one value per plan, never one per organization.
  "plan.slug",
  "provider",
  "destination",
  "type",
  "operation",
  // Closed enums on the secrets status_change and revocation outcome counters.
  "new_status",
  "trigger",
  // Build info gauge labels — single-value per deploy, no cardinality concern
  "service.version",
  "git.commit.sha",
  "node.version"
];

// Every meter that predates the InfisicalCore allowlist. None have a View, so their per-actor / unbounded
// labels (user.email, client.address, syncId, ...) flow through unchanged unless dropped wholesale via
// OTEL_DROP_HIGH_CARDINALITY_METERS. Kept on by default for self-hosted; dropped in multi-tenant/cloud.
export const HIGH_CARDINALITY_METER_NAMES = ["Infisical", "API", "SecretSyncs", "PkiSyncs", "Integrations"];

// Per-instrument series ceiling on the two allowlisted Views. This is the SDK's own default made explicit.
export const METER_AGGREGATION_CARDINALITY_LIMIT = 2000;

// Meter used by @opentelemetry/instrumentation-http for http.server.duration / http.client.duration.
export const HTTP_INSTRUMENTATION_METER_NAME = "@opentelemetry/instrumentation-http";

// HttpInstrumentation reads OTEL_SEMCONV_STABILITY_OPT_IN at construction; default to stable "http".
// Honour explicit "http/dup" unchanged so old and stable HTTP metrics can run side by side during migration.
export const resolveHttpSemconvOptIn = (current?: string): string => {
  const tokens = (current ?? "")
    .split(",")
    .map((token) => token.trim())
    .filter(Boolean);

  if (tokens.some((token) => token.toLowerCase() === "http/dup")) return tokens.join(",");

  const otherNamespaces = tokens.filter((token) => token.toLowerCase() !== "http");
  return [...otherNamespaces, "http"].join(",");
};

export const DEFAULT_DIAG_LOG_LEVEL = DiagLogLevel.WARN;

const DIAG_LOG_LEVELS = new Map<string, DiagLogLevel>([
  ["NONE", DiagLogLevel.NONE],
  ["ERROR", DiagLogLevel.ERROR],
  ["WARN", DiagLogLevel.WARN],
  ["INFO", DiagLogLevel.INFO],
  ["DEBUG", DiagLogLevel.DEBUG],
  ["VERBOSE", DiagLogLevel.VERBOSE],
  ["ALL", DiagLogLevel.ALL]
]);

// Accepts OTel's level names in any case. Anything else falls back with a warning instead of refusing to boot.
// console, not diag: diag prints nothing until setLogger, which needs this result, and the app logger isn't loaded yet.
export const parseDiagLogLevel = (value?: string): DiagLogLevel => {
  const name = value?.trim().toUpperCase();
  if (!name) return DEFAULT_DIAG_LOG_LEVEL;
  const level = DIAG_LOG_LEVELS.get(name);
  if (level === undefined) {
    // eslint-disable-next-line no-console
    console.warn(
      `Telemetry: ignoring OTEL_DIAG_LOG_LEVEL "${value}", expected one of NONE, ERROR, WARN, INFO, DEBUG, VERBOSE or ALL. Using WARN.`
    );
    return DEFAULT_DIAG_LOG_LEVEL;
  }
  return level;
};

// Allowlist for http.server.duration: bounded labels only; drops unbounded host/peer attrs an upgrade might reintroduce.
export const HTTP_INSTRUMENTATION_METER_ATTRIBUTES = [
  "http.request.method",
  "http.response.status_code",
  "http.route",
  "error.type",
  // Old names for "http/dup" migration; inert under plain "http" but needed so dup'd metrics stay filterable.
  "http.method",
  "http.status_code",
  "http.flavor",
  "http.scheme"
  // net.host.* / net.peer.* omitted on purpose; client-controlled or per-destination, and unbounded.
];
