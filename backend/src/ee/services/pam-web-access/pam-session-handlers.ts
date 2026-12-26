import { PamAccountType } from "@app/ee/services/pam/pam-enums";

import { handleClickhouseSession } from "./clickhouse/pam-clickhouse-session-handler";
import { handleMssqlSession } from "./mssql/pam-mssql-session-handler";
import { handleMysqlSession } from "./mysql/pam-mysql-session-handler";
import { TSessionContext, TSessionHandlerResult } from "./pam-web-access-types";
import { handleCockroachdbSession, handlePostgresSession } from "./postgres/pam-postgres-session-handler";
import { handleRdpSession } from "./rdp/pam-rdp-session-handler";
import { handleRedisSession } from "./redis/pam-redis-session-handler";
import { handleSnowflakeSession } from "./snowflake/pam-snowflake-session-handler";
import { handleSSHSession } from "./ssh/pam-ssh-session-handler";

export type TWebAccessHandler = (
  ctx: TSessionContext,
  params: { connectionDetails: Record<string, unknown>; credentials: Record<string, unknown> }
) => Promise<TSessionHandlerResult>;

type TSessionHandlerEntry = {
  gatewayAccountType: PamAccountType;
  handler: TWebAccessHandler;
  // A gateway advertising `pamWebAccess` runs the session itself, so `handler` only serves one that doesn't: an
  // older gateway, or one that can't start its worker
  runsOnGateway?: boolean;
} & (
  | { hasAiQueryAssist?: false }
  // The AI model writes SQL for this dialect, so the name must match the one `handler` gives it
  | { hasAiQueryAssist: true; dialectName: string }
);

export const SESSION_HANDLERS: Partial<Record<PamAccountType, TSessionHandlerEntry>> = {
  [PamAccountType.Postgres]: {
    gatewayAccountType: PamAccountType.Postgres,
    handler: handlePostgresSession,
    hasAiQueryAssist: true,
    dialectName: "Postgres",
    runsOnGateway: true
  },
  [PamAccountType.CockroachDB]: {
    gatewayAccountType: PamAccountType.Postgres,
    handler: handleCockroachdbSession,
    hasAiQueryAssist: true,
    dialectName: "CockroachDB",
    runsOnGateway: true
  },
  [PamAccountType.MySQL]: {
    gatewayAccountType: PamAccountType.MySQL,
    handler: handleMysqlSession,
    hasAiQueryAssist: true,
    dialectName: "MySQL",
    runsOnGateway: true
  },
  [PamAccountType.MsSQL]: {
    gatewayAccountType: PamAccountType.MsSQL,
    handler: handleMssqlSession,
    hasAiQueryAssist: true,
    dialectName: "MSSQL",
    runsOnGateway: true
  },
  [PamAccountType.Redis]: {
    gatewayAccountType: PamAccountType.Redis,
    handler: handleRedisSession,
    runsOnGateway: true
  },
  [PamAccountType.Snowflake]: {
    gatewayAccountType: PamAccountType.Snowflake,
    handler: handleSnowflakeSession,
    hasAiQueryAssist: true,
    dialectName: "Snowflake",
    runsOnGateway: true
  },
  [PamAccountType.ClickHouse]: {
    gatewayAccountType: PamAccountType.ClickHouse,
    handler: handleClickhouseSession,
    hasAiQueryAssist: true,
    dialectName: "ClickHouse",
    runsOnGateway: true
  },
  [PamAccountType.SSH]: {
    gatewayAccountType: PamAccountType.SSH,
    handler: handleSSHSession,
    runsOnGateway: true
  },
  [PamAccountType.Windows]: {
    gatewayAccountType: PamAccountType.Windows,
    handler: handleRdpSession
  },
  // Windows AD accounts use RDP through the Windows gateway protocol
  [PamAccountType.WindowsAd]: {
    gatewayAccountType: PamAccountType.Windows,
    handler: handleRdpSession
  }
};

export const PAM_GATEWAY_WEB_ACCESS_CAPABILITY = "pamWebAccess";

export const gatewayRunsWebAccess = (gateway: { capabilities?: unknown } | null | undefined) =>
  (gateway?.capabilities as Record<string, unknown> | null | undefined)?.[PAM_GATEWAY_WEB_ACCESS_CAPABILITY] === true;
