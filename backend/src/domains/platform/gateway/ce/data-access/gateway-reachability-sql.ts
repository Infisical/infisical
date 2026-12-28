import { TableName } from "@app/db/schemas";

import { GatewayTransports } from "../models/gateway-transport";

// Any configured transport with a fresh probe, so a dual gateway stays up when one path breaks.
const TABLE = TableName.GatewayV2;

export const buildGatewayReachableSql = () => {
  const isFresh = (probe: string) =>
    `("${TABLE}"."${probe}" IS NOT NULL AND "${TABLE}"."${probe}" + make_interval(secs => COALESCE("${TABLE}"."heartbeatTTL", 0) + ${GatewayTransports.HEARTBEAT_BUFFER_SECONDS}) > NOW())`;

  return `(COALESCE("${TABLE}"."heartbeatTTL", 0) > 0 AND (("${TABLE}"."directAddress" IS NOT NULL AND ${isFresh(
    "directHeartbeat"
  )}) OR ("${TABLE}"."relayId" IS NOT NULL AND ${isFresh("heartbeat")})))`;
};

// Ignores which transports are configured now: a gateway whose relay was deleted still needs alerting.
export const buildGatewayProbedSql = () =>
  `("${TABLE}"."directHeartbeat" IS NOT NULL OR "${TABLE}"."heartbeat" IS NOT NULL)`;

// The last successful probe on any transport. GREATEST skips NULLs, and only a successful probe writes either column.
export const buildGatewayLastSeenSql = () => `GREATEST("${TABLE}"."heartbeat", "${TABLE}"."directHeartbeat")`;
