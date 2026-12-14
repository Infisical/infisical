import { z } from "zod";

// A newer gateway may report kinds this list lacks; they are kept as reported so a heartbeat never fails over one.
export enum GatewayFailureKind {
  Dns = "dns",
  TcpRefused = "tcp_refused",
  TcpTimeout = "tcp_timeout",
  TlsUntrusted = "tls_untrusted",
  CertExpired = "cert_expired",
  Proxy = "proxy",
  SshAuth = "ssh_auth",
  ClockSkew = "clock_skew",
  ConnectionClosed = "connection_closed",
  HttpStatus = "http_status",
  NotConnectedToRelay = "not_connected_to_relay",
  GatewayUnresponsive = "gateway_unresponsive",
  NoRelayAssigned = "no_relay_assigned",
  Unknown = "unknown"
}

export enum GatewayProbeHop {
  InfisicalToRelay = "infisical_to_relay",
  RelayToGateway = "relay_to_gateway",
  InfisicalToGateway = "infisical_to_gateway"
}

const MAX_MESSAGE_LENGTH = 500;

const truncate = (message: string) =>
  message.length > MAX_MESSAGE_LENGTH ? message.slice(0, MAX_MESSAGE_LENGTH) : message;

const ReportedTransportSchema = z.object({
  connected: z.boolean(),
  lastConnectedAt: z.string().datetime({ offset: true }).optional(),
  lastError: z
    .object({
      kind: z.string().max(64),
      message: z.string().max(65536).transform(truncate),
      at: z.string().datetime({ offset: true })
    })
    .optional()
});

export const GatewayReportedStatusSchema = z.object({
  startedAt: z.string().datetime({ offset: true }),
  uptimeSeconds: z.number().int().nonnegative(),
  os: z.string().max(32),
  arch: z.string().max(32),
  deployMode: z.string().max(32),
  clockSkewSeconds: z.number().int().optional(),
  transports: z
    .object({
      api: ReportedTransportSchema.optional(),
      relay: ReportedTransportSchema.optional(),
      direct: ReportedTransportSchema.optional()
    })
    .strip()
});

export type TGatewayReportedStatus = z.infer<typeof GatewayReportedStatusSchema>;

// Hop and kind are read as strings: a row written by a newer release during a rolling upgrade can hold new values.
export const GatewayProbeStatusSchema = z.object({
  transports: z
    .object({
      transport: z.enum(["relay", "direct"]),
      ok: z.boolean(),
      at: z.string(),
      hop: z.string().max(64).optional(),
      kind: z.string().max(64).optional(),
      message: z.string().optional()
    })
    .array()
}) as z.ZodType<TGatewayProbeStatus>;

export type TGatewayProbeResult = {
  transport: "relay" | "direct";
  ok: boolean;
  at: string;
  hop?: GatewayProbeHop;
  kind?: GatewayFailureKind;
  message?: string;
};

export type TGatewayProbeStatus = { transports: TGatewayProbeResult[] };

const includesAny = (message: string, needles: string[]) => needles.some((needle) => message.includes(needle));

const kindFromNetworkError = (message: string): GatewayFailureKind | null => {
  if (includesAny(message, ["ENOTFOUND", "EAI_AGAIN", "getaddrinfo"])) return GatewayFailureKind.Dns;
  if (includesAny(message, ["certificate has expired", "CERT_HAS_EXPIRED"])) return GatewayFailureKind.CertExpired;
  if (message.includes("ECONNREFUSED")) return GatewayFailureKind.TcpRefused;
  if (includesAny(message, ["ETIMEDOUT", "EHOSTUNREACH", "ENETUNREACH", "timeout"]))
    return GatewayFailureKind.TcpTimeout;
  if (includesAny(message, ["certificate", "self-signed", "self signed", "unable to verify", "authorization failed"])) {
    return GatewayFailureKind.TlsUntrusted;
  }
  if (includesAny(message, ["ECONNRESET", "socket hang up", "disconnected", "EPIPE"])) {
    return GatewayFailureKind.ConnectionClosed;
  }
  return null;
};

const PROBE_TIMEOUT_MESSAGE = "TCP connection timeout";

// Matches the gateway tunnel client's messages: "Gateway ..." and "Failed to establish gateway mTLS" mean the gateway leg.
export const classifyProbeFailure = (
  transport: "relay" | "direct",
  rawMessage: string
): { hop?: GatewayProbeHop; kind: GatewayFailureKind } => {
  const message = rawMessage ?? "";
  const gatewayHop = transport === "relay" ? GatewayProbeHop.RelayToGateway : GatewayProbeHop.InfisicalToGateway;

  if (message.includes("no reachable transport")) {
    return { hop: GatewayProbeHop.InfisicalToRelay, kind: GatewayFailureKind.NoRelayAssigned };
  }

  if (message === PROBE_TIMEOUT_MESSAGE) {
    return transport === "relay"
      ? { kind: GatewayFailureKind.TcpTimeout }
      : { hop: GatewayProbeHop.InfisicalToGateway, kind: GatewayFailureKind.TcpTimeout };
  }

  if (message.startsWith("Failed to establish gateway mTLS") || message.startsWith("Gateway ")) {
    if (
      transport === "relay" &&
      includesAny(message, ["disconnected before secure TLS", "ECONNRESET", "socket hang up", "EPIPE"])
    ) {
      // The relay accepts Infisical's TLS, then closes at once when the gateway holds no tunnel to it.
      return { hop: GatewayProbeHop.RelayToGateway, kind: GatewayFailureKind.NotConnectedToRelay };
    }
    if (includesAny(message, ["authorization failed", "a gateway other than"])) {
      return { hop: gatewayHop, kind: GatewayFailureKind.TlsUntrusted };
    }
    const kind = kindFromNetworkError(message);
    if (transport === "relay" && (!kind || kind === GatewayFailureKind.TcpTimeout)) {
      return { hop: GatewayProbeHop.RelayToGateway, kind: GatewayFailureKind.GatewayUnresponsive };
    }
    return { hop: gatewayHop, kind: kind ?? GatewayFailureKind.Unknown };
  }

  if (includesAny(message, ["Connection closed without receiving response", "Probe response"])) {
    return { hop: gatewayHop, kind: GatewayFailureKind.GatewayUnresponsive };
  }

  if (transport === "relay") {
    // Everything else on a relay happens before the gateway leg: the relay connection, its DNS, or host checks.
    return { hop: GatewayProbeHop.InfisicalToRelay, kind: kindFromNetworkError(message) ?? GatewayFailureKind.Unknown };
  }
  return { hop: GatewayProbeHop.InfisicalToGateway, kind: kindFromNetworkError(message) ?? GatewayFailureKind.Unknown };
};

export const buildProbeFailure = (transport: "relay" | "direct", at: Date, error: unknown): TGatewayProbeResult => {
  const message = error instanceof Error ? error.message : String(error);
  return {
    transport,
    ok: false,
    at: at.toISOString(),
    ...classifyProbeFailure(transport, message),
    message: truncate(message)
  };
};

const HOP_LABELS: Record<GatewayProbeHop, string> = {
  [GatewayProbeHop.InfisicalToRelay]: "Infisical could not reach the relay",
  [GatewayProbeHop.RelayToGateway]: "the relay could not reach the gateway",
  [GatewayProbeHop.InfisicalToGateway]: "Infisical could not reach the gateway directly"
};

const NO_HOP_LABELS: Record<"relay" | "direct", string> = {
  relay: "the health check over the relay got no answer in time",
  direct: "the direct health check got no answer in time"
};

const KIND_LABELS: Partial<Record<GatewayFailureKind, string>> = {
  [GatewayFailureKind.CertExpired]: "a certificate has expired",
  [GatewayFailureKind.NoRelayAssigned]: "the gateway has no relay assigned",
  [GatewayFailureKind.Dns]: "the hostname did not resolve",
  [GatewayFailureKind.TcpRefused]: "the connection was refused",
  [GatewayFailureKind.TcpTimeout]: "the connection timed out",
  [GatewayFailureKind.TlsUntrusted]: "its certificate was not trusted",
  [GatewayFailureKind.ConnectionClosed]: "the connection was closed",
  [GatewayFailureKind.NotConnectedToRelay]: "the gateway is not connected to the relay",
  [GatewayFailureKind.GatewayUnresponsive]: "the gateway did not answer"
};

const MAX_DESCRIBED_MESSAGE_LENGTH = 200;

export const describeProbeFailures = (status: TGatewayProbeStatus | null) => {
  const failures = (status?.transports ?? []).filter((result) => !result.ok);
  if (!failures.length) return "The gateway did not answer the health check.";
  const reasons = failures.map((result) => {
    if (!result.hop) return NO_HOP_LABELS[result.transport];
    const hop = HOP_LABELS[result.hop];
    const kind = result.kind ? KIND_LABELS[result.kind] : undefined;
    if (kind) return `${hop} (${kind})`;
    return result.message ? `${hop}: ${result.message.slice(0, MAX_DESCRIBED_MESSAGE_LENGTH)}` : hop;
  });
  return `Health check failed: ${reasons.join("; ")}.`;
};
