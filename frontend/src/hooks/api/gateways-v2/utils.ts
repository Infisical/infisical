import type { TGatewayV2 } from "./types";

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

// Mirrors the API's pinned version rule: a CLI release number, never a tag or a build suffix.
const GATEWAY_CLI_RELEASE_REGEX = /^\d{1,4}\.\d{1,4}\.\d{1,6}$/;

export const isGatewayCliReleaseVersion = (value: string) => GATEWAY_CLI_RELEASE_REGEX.test(value);

// Release tags read v0.45.19, so accept one pasted from GitHub and send the bare number.
export const normalizeGatewayCliVersion = (value: string) => value.trim().replace(/^v/i, "");

const parseCliVersionNumbers = (version: string) => {
  const match = /^(\d+)\.(\d+)\.(\d+)/.exec(version);
  return match ? [Number(match[1]), Number(match[2]), Number(match[3])] : null;
};

const isNewerCliVersion = (candidate: string, current: string) => {
  const candidateParts = parseCliVersionNumbers(candidate);
  const currentParts = parseCliVersionNumbers(current);
  if (!candidateParts || !currentParts) return false;
  const index = candidateParts.findIndex((part, i) => part !== currentParts[i]);
  return index !== -1 && candidateParts[index] > currentParts[index];
};

const asSentence = (text: string) => {
  const trimmed = text.trim();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
};

export type TGatewayUpdateStateKind =
  | "organization-off"
  | "update-manually"
  | "host-off"
  | "failed"
  | "updating"
  | "update-pending"
  | "up-to-date";

// The badge names only the kind, so it fits a narrow details column. The detail, shown on hover, names the version:
// the gateway's own messages do, and so does each fallback here.
export type TGatewayUpdateState = {
  kind: TGatewayUpdateStateKind;
  detail?: string;
};

export const getGatewayUpdateState = (
  gateway: Pick<TGatewayV2, "autoUpdate" | "cliVersion" | "cliVersionReportedAt">
): TGatewayUpdateState | null => {
  const { mode, organizationEnabled, targetVersion, status } = gateway.autoUpdate;

  // Infisical never updates a gateway set to manual updates, so it has no update state to show.
  if (mode === "manual") return null;

  if (!organizationEnabled)
    return {
      kind: "organization-off",
      detail: "Automatic gateway updates are turned off in the organization's gateway settings."
    };

  if (!status) {
    // A gateway that never connected has nothing to report yet.
    if (!gateway.cliVersionReportedAt) return null;
    return {
      kind: "update-manually",
      detail:
        "This gateway runs an Infisical CLI that can't update itself. Update it by hand once to receive updates automatically."
    };
  }

  const message = status.message?.trim() ? asSentence(status.message) : undefined;
  const toVersion = status.version ? ` to v${status.version}` : "";

  if (status.state === "disabled")
    return {
      kind: "host-off",
      detail: message ?? "The gateway reports that it can't update itself where it runs."
    };

  if (status.state === "failed")
    return {
      kind: "failed",
      detail:
        message ?? `The update${toVersion} failed. The gateway keeps running its previous version.`
    };

  if (status.state === "pending")
    return {
      kind: "updating",
      detail:
        message ??
        `The gateway is updating${toVersion}. It's downloading the release, or waiting for active connections to close before it restarts.`
    };

  if (!targetVersion)
    return {
      kind: "up-to-date",
      detail:
        "Infisical hasn't found a release to update to yet. An instance that can't reach GitHub only updates gateways to a pinned version."
    };

  if (gateway.cliVersion === targetVersion) return { kind: "up-to-date" };

  // A gateway that follows the latest release never moves back, so one ahead of the rollout stays put.
  if (
    mode === "latest" &&
    gateway.cliVersion &&
    isNewerCliVersion(gateway.cliVersion, targetVersion)
  )
    return {
      kind: "up-to-date",
      detail: "This gateway already runs a newer version than the latest release rolled out."
    };

  return {
    kind: "update-pending",
    detail: `The gateway starts the update to v${targetVersion} on its next check-in, within a few minutes.`
  };
};

// These states change on the gateway's next heartbeats, without anyone acting on the page.
export const isGatewayUpdateInFlight = (
  gateway?: Pick<TGatewayV2, "autoUpdate" | "cliVersion" | "cliVersionReportedAt">
) => {
  const kind = gateway && getGatewayUpdateState(gateway)?.kind;
  return kind === "updating" || kind === "update-pending";
};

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
