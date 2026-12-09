import { CircleCheckIcon, CircleDashedIcon, CircleXIcon } from "lucide-react";

import {
  getGatewayTransportHealth,
  getLastSeenHeartbeat,
  isGatewayHealthy
} from "@app/hooks/api/gateways-v2/utils";

import { HealthHoverCard, heartbeatText } from "../../HealthHoverCard";

const GATEWAY_DOCS =
  "https://infisical.com/docs/documentation/platform/gateways/gateway-deployment";

export const GatewayHealthStatus = ({
  heartbeat,
  relayId,
  directAddress,
  directHeartbeat,
  heartbeatTTL
}: {
  heartbeat?: string | null;
  relayId?: string | null;
  directAddress?: string | null;
  directHeartbeat?: string | null;
  heartbeatTTL?: number | null;
}) => {
  const lastSeen = getLastSeenHeartbeat({ heartbeat, directHeartbeat });
  if (!lastSeen && heartbeatTTL === null && !directAddress && !relayId) {
    return (
      <HealthHoverCard
        variant="warning"
        icon={<CircleDashedIcon />}
        label="Unregistered"
        meaning="This gateway hasn't connected to Infisical yet. Run its deployment command on the host to register it."
        docsHref={GATEWAY_DOCS}
      />
    );
  }

  const gateway = {
    heartbeat,
    relayId: relayId ?? null,
    directAddress,
    directHeartbeat,
    heartbeatTTL
  };
  const isHealthy = isGatewayHealthy(gateway);
  const transports = getGatewayTransportHealth(gateway);

  return (
    <HealthHoverCard
      variant={isHealthy ? "success" : "danger"}
      icon={isHealthy ? <CircleCheckIcon /> : <CircleXIcon />}
      label={isHealthy ? "Healthy" : "Unreachable"}
      meaning={
        isHealthy
          ? "Heartbeats are arriving on schedule, so resources can connect through this gateway."
          : "No heartbeat arrived in time, so resources can't connect through this gateway. Check that it's running and can reach Infisical, then trigger a health check."
      }
      heartbeats={
        transports.length
          ? transports.map((transport) => ({
              label: transport.label,
              value: heartbeatText(transport.probedAt),
              healthy: transport.isHealthy
            }))
          : [{ value: heartbeatText(lastSeen) }]
      }
      docsHref={GATEWAY_DOCS}
    />
  );
};
