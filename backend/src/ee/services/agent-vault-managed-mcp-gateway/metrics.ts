import { isTelemetryEnabled, resolveCoreMeter } from "@app/lib/telemetry/metrics";

// Closed enums only: no server, host, org or tool ever becomes a label.
export const MANAGED_MCP_METRIC_METHODS = [
  "tools/call",
  "tools/list",
  "initialize",
  "ping",
  "server/discover",
  "other"
] as const;
export type TManagedMcpMetricMethod = (typeof MANAGED_MCP_METRIC_METHODS)[number];

export const MANAGED_MCP_REFUSAL_REASONS = [
  "none",
  "not-found",
  "turned-off",
  "origin",
  "method",
  "unauthenticated",
  "token-refused",
  "revoked",
  "blocked",
  "free-limit",
  "rate-limited",
  "busy",
  "unreadable",
  "unavailable",
  "upstream-unreachable",
  "upstream-protocol"
] as const;
export type TManagedMcpRefusalReason = (typeof MANAGED_MCP_REFUSAL_REASONS)[number];

export const toManagedMcpMetricMethod = (method: string | undefined): TManagedMcpMetricMethod =>
  (MANAGED_MCP_METRIC_METHODS as readonly string[]).includes(method ?? "")
    ? (method as TManagedMcpMetricMethod)
    : "other";

type TMeter = ReturnType<typeof resolveCoreMeter>;
let instruments: {
  requests: ReturnType<TMeter["createCounter"]>;
  inFlight: ReturnType<TMeter["createUpDownCounter"]>;
} | null = null;

// Resolved on first use, after setupTelemetry has installed the real meter provider.
const getInstruments = () => {
  if (!instruments) {
    const meter = resolveCoreMeter();
    instruments = {
      requests: meter.createCounter("infisical.agent_vault.managed_mcp.request.count", {
        description:
          "Requests to the managed MCP gateway by MCP method and the reason one was refused ('none' when it wasn't).",
        unit: "{request}"
      }),
      inFlight: meter.createUpDownCounter("infisical.agent_vault.managed_mcp.calls_in_flight", {
        description: "Upstream requests the managed MCP gateway has running on this pod.",
        unit: "{call}"
      })
    };
  }
  return instruments;
};

const safely = (record: () => void) => {
  try {
    if (isTelemetryEnabled()) record();
  } catch {
    // metrics must never break the path they observe
  }
};

export const recordManagedMcpRequest = (method: string | undefined, reason: TManagedMcpRefusalReason) =>
  safely(() =>
    getInstruments().requests.add(1, { "mcp.method": toManagedMcpMetricMethod(method), "mcp.refusal_reason": reason })
  );

export const recordManagedMcpCallsInFlight = (delta: 1 | -1) => safely(() => getInstruments().inFlight.add(delta));
