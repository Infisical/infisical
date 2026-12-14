import axios from "axios";
import { formatDistanceToNow } from "date-fns";

import {
  GatewayFailureKind,
  GatewayProbeHop,
  TGatewayProbeResult,
  TGatewayReportedStatus,
  TGatewayV2WithAuthMethod
} from "./types";

export const HEARTBEAT_BUFFER_SECONDS = 30;

export const isGatewayHealthy = (gateway: {
  heartbeat?: string | null;
  relayId: string | null;
  directAddress?: string | null;
  directHeartbeat?: string | null;
  heartbeatTTL?: number | null;
}): boolean => {
  if (!gateway.heartbeatTTL) return false;

  const isFresh = (probedAt?: string | null) =>
    Boolean(probedAt) &&
    new Date(probedAt as string).getTime() +
      ((gateway.heartbeatTTL as number) + HEARTBEAT_BUFFER_SECONDS) * 1000 >
      Date.now();

  // Mirrors buildGatewayReachableSql: a transport counts only while it is still configured.
  return (
    (Boolean(gateway.directAddress) && isFresh(gateway.directHeartbeat)) ||
    (Boolean(gateway.relayId) && isFresh(gateway.heartbeat))
  );
};

export const getLastSeenHeartbeat = (gateway: {
  heartbeat?: string | null;
  directHeartbeat?: string | null;
}): string | null => {
  const probes = [gateway.directHeartbeat, gateway.heartbeat].filter(Boolean) as string[];
  if (!probes.length) return null;
  return probes.reduce((latest, probe) =>
    new Date(probe).getTime() > new Date(latest).getTime() ? probe : latest
  );
};

// Releases report a bare number such as 0.45.11; a source build reports "devel".
export const formatGatewayCliVersion = (cliVersion: string) =>
  cliVersion === "devel" ? cliVersion : `v${cliVersion}`;

export type TGatewayTransportHealth = {
  transport: "direct" | "relay";
  label: string;
  isHealthy: boolean;
  probedAt: string | null;
};

// The aggregate badge answers "is this gateway usable", not "which path is broken".
export const getGatewayTransportHealth = (gateway: {
  heartbeat?: string | null;
  relayId?: string | null;
  directAddress?: string | null;
  directHeartbeat?: string | null;
  heartbeatTTL?: number | null;
}): TGatewayTransportHealth[] => {
  const isFresh = (probedAt?: string | null) =>
    Boolean(gateway.heartbeatTTL) &&
    Boolean(probedAt) &&
    new Date(probedAt as string).getTime() +
      ((gateway.heartbeatTTL as number) + HEARTBEAT_BUFFER_SECONDS) * 1000 >
      Date.now();

  const transports: TGatewayTransportHealth[] = [];
  if (gateway.directAddress) {
    transports.push({
      transport: "direct",
      label: "Direct",
      isHealthy: isFresh(gateway.directHeartbeat),
      probedAt: gateway.directHeartbeat ?? null
    });
  }
  if (gateway.relayId) {
    transports.push({
      transport: "relay",
      label: "Relay",
      isHealthy: isFresh(gateway.heartbeat),
      probedAt: gateway.heartbeat ?? null
    });
  }
  return transports;
};

// Phrased for the gateway's own connections, seen from its host.
const FAILURE_HINTS: Partial<Record<GatewayFailureKind, string>> = {
  [GatewayFailureKind.Dns]:
    "The name does not resolve from the gateway's host. Check the DNS servers it uses and the spelling of the domain.",
  [GatewayFailureKind.TcpRefused]:
    "The host answered but nothing accepts connections on that port. Check the address and port, and that the service is running.",
  [GatewayFailureKind.TcpTimeout]:
    "Nothing answered in time. A firewall or security group is probably dropping the gateway's outbound traffic.",
  [GatewayFailureKind.TlsUntrusted]:
    "The certificate presented is not trusted. A TLS-inspecting proxy is the usual cause: allowlist the host in the proxy.",
  [GatewayFailureKind.CertExpired]:
    "A certificate has expired. Check the gateway host's clock, then restart the gateway.",
  [GatewayFailureKind.Proxy]:
    "The HTTP proxy could not be reached or refused the request. Check HTTPS_PROXY and NO_PROXY on the gateway's host.",
  [GatewayFailureKind.SshAuth]:
    "The relay refused the gateway's credentials. Restart the gateway and check its host's clock.",
  [GatewayFailureKind.ClockSkew]:
    "Certificates are time-bound, so a wrong clock breaks authentication. Enable NTP on the gateway's host.",
  [GatewayFailureKind.ConnectionClosed]:
    "The connection was closed by the other side or by something in between, such as a proxy or firewall.",
  [GatewayFailureKind.HttpStatus]:
    "Something answered with an HTTP error. Check that the gateway's domain points at this Infisical instance."
};

// Phrased for Infisical's own connections to the relay and the gateway.
const PROBE_HINTS: Partial<Record<GatewayFailureKind, string>> = {
  [GatewayFailureKind.Dns]:
    "The name does not resolve from Infisical. Check that the address the gateway registered is resolvable from where Infisical runs.",
  [GatewayFailureKind.TcpRefused]:
    "The host answered but nothing accepts connections on that port. Check the address and port, and that the service is running.",
  [GatewayFailureKind.TcpTimeout]:
    "Nothing answered in time. A firewall or security group is probably dropping Infisical's connection.",
  [GatewayFailureKind.TlsUntrusted]:
    "Infisical did not trust the certificate presented. Restart the gateway so it fetches current certificates, and check that nothing in between intercepts TLS.",
  [GatewayFailureKind.CertExpired]:
    "A certificate has expired. Check the gateway host's clock, then restart the gateway.",
  [GatewayFailureKind.ConnectionClosed]:
    "The connection was closed by the other side or by something in between, such as a proxy or load balancer.",
  [GatewayFailureKind.NotConnectedToRelay]:
    "Check that the gateway is running and can reach the relay's SSH port (2222 by default) from its host.",
  [GatewayFailureKind.GatewayUnresponsive]:
    "The connection reached the gateway's side but the gateway did not answer. Check that the gateway process is running.",
  [GatewayFailureKind.NoRelayAssigned]:
    "The gateway has no relay to connect through. Restart it, or start it with --target-relay-name."
};

const PROBE_HOP_TITLES: Record<GatewayProbeHop, string> = {
  [GatewayProbeHop.InfisicalToRelay]: "Infisical can't reach the relay",
  [GatewayProbeHop.RelayToGateway]: "The relay can't reach the gateway",
  [GatewayProbeHop.InfisicalToGateway]: "Infisical can't reach the gateway directly"
};

const PROBE_KIND_TITLES: Partial<Record<GatewayFailureKind, string>> = {
  [GatewayFailureKind.NotConnectedToRelay]: "The gateway isn't connected to its relay",
  [GatewayFailureKind.NoRelayAssigned]: "The gateway has no relay assigned"
};

const NO_HOP_TITLES: Record<TGatewayProbeResult["transport"], string> = {
  relay: "The health check over the relay timed out",
  direct: "The direct health check timed out"
};

const REPORTED_TRANSPORT_TITLES: Record<keyof TGatewayReportedStatus["transports"], string> = {
  api: "The gateway can't reach Infisical",
  relay: "The gateway can't reach its relay",
  direct: "The gateway's direct listener failed"
};

export type TGatewayDiagnosisFinding = {
  source: "infisical" | "gateway";
  title: string;
  message?: string;
  hint?: string;
  at: string;
};

const doctorCommandFor = (name: string, deployMode?: string) => {
  const command = `infisical gateway doctor ${name}`;
  switch (deployMode) {
    case "systemd":
      return `sudo ${command}`;
    case "kubernetes":
      return `kubectl exec <gateway-pod> -- ${command}`;
    case "container":
      return `docker exec <gateway-container> ${command}`;
    default:
      return command;
  }
};

export const getGatewayDiagnosis = (gateway: TGatewayV2WithAuthMethod) => {
  const findings: TGatewayDiagnosisFinding[] = [];

  (gateway.probeStatus?.transports ?? []).forEach((result) => {
    if (result.ok) return;
    const kindTitle = result.kind ? PROBE_KIND_TITLES[result.kind] : undefined;
    const hopTitle = result.hop ? PROBE_HOP_TITLES[result.hop] : undefined;
    findings.push({
      source: "infisical",
      title:
        kindTitle ??
        hopTitle ??
        NO_HOP_TITLES[result.transport] ??
        "Infisical can't reach the gateway",
      message: result.message,
      hint: result.kind ? PROBE_HINTS[result.kind] : undefined,
      at: result.at
    });
  });
  const hasProbeFailure = findings.length > 0;

  const reported = gateway.reportedStatus;
  if (reported) {
    (
      Object.keys(REPORTED_TRANSPORT_TITLES) as (keyof TGatewayReportedStatus["transports"])[]
    ).forEach((transport) => {
      const state = reported.transports[transport];
      if (!state || state.connected || !state.lastError) return;
      findings.push({
        source: "gateway",
        title: REPORTED_TRANSPORT_TITLES[transport],
        message: state.lastError.message,
        hint: FAILURE_HINTS[state.lastError.kind as GatewayFailureKind],
        at: state.lastError.at
      });
    });
    if (reported.clockSkewSeconds !== undefined && Math.abs(reported.clockSkewSeconds) >= 30) {
      findings.push({
        source: "gateway",
        title: `The gateway's clock is off by ${Math.abs(reported.clockSkewSeconds)} seconds`,
        hint: FAILURE_HINTS[GatewayFailureKind.ClockSkew],
        at: gateway.reportedStatusAt ?? reported.startedAt
      });
    }
  }

  const healthy = isGatewayHealthy(gateway);
  const hasTransport = Boolean(gateway.relayId || gateway.directAddress);
  const lastReportedAt = gateway.reportedStatusAt ?? null;
  // A gateway's heartbeat carries its status, so one that was heard from without a status runs an older CLI.
  const runsOldCli = !reported && Boolean(getLastSeenHeartbeat(gateway));

  let summary = "The gateway hasn't reported its own status yet.";
  if (lastReportedAt) {
    summary = `Last heard from the gateway ${formatDistanceToNow(new Date(lastReportedAt), { addSuffix: true })}.`;
  } else if (runsOldCli) {
    summary =
      "This gateway runs an Infisical CLI release that doesn't report its own status. Upgrade it to see its view here.";
  }

  return {
    show: hasTransport && (!healthy || hasProbeFailure || findings.length > 0),
    healthy,
    findings,
    summary,
    doctorCommand: runsOldCli ? null : doctorCommandFor(gateway.name, reported?.deployMode)
  };
};

export const getGatewayHealthCheckError = (error: unknown) => {
  const fallback = "The gateway did not answer the health check.";
  if (axios.isAxiosError(error)) {
    const message = (error.response?.data as { message?: unknown } | undefined)?.message;
    const text = typeof message === "string" && message ? message : fallback;
    // Infisical answers 400 when its probe fails; any other status is not about reaching the gateway.
    const title =
      !error.response || error.response.status === 400
        ? "Gateway is unreachable"
        : "Health check failed";
    return { title, text };
  }
  return {
    title: "Gateway is unreachable",
    text: error instanceof Error && error.message ? error.message : fallback
  };
};
