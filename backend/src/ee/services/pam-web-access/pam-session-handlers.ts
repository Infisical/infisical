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
  hasAiQueryAssist?: boolean;
};

export const SESSION_HANDLERS: Partial<Record<PamAccountType, TSessionHandlerEntry>> = {
  [PamAccountType.Postgres]: {
    gatewayAccountType: PamAccountType.Postgres,
    handler: handlePostgresSession,
    hasAiQueryAssist: true
  },
  [PamAccountType.CockroachDB]: {
    gatewayAccountType: PamAccountType.Postgres,
    handler: handleCockroachdbSession,
    hasAiQueryAssist: true
  },
  [PamAccountType.MySQL]: {
    gatewayAccountType: PamAccountType.MySQL,
    handler: handleMysqlSession,
    hasAiQueryAssist: true
  },
  [PamAccountType.MsSQL]: {
    gatewayAccountType: PamAccountType.MsSQL,
    handler: handleMssqlSession,
    hasAiQueryAssist: true
  },
  [PamAccountType.Redis]: {
    gatewayAccountType: PamAccountType.Redis,
    handler: handleRedisSession
  },
  [PamAccountType.Snowflake]: {
    gatewayAccountType: PamAccountType.Snowflake,
    handler: handleSnowflakeSession,
    hasAiQueryAssist: true
  },
  [PamAccountType.ClickHouse]: {
    gatewayAccountType: PamAccountType.ClickHouse,
    handler: handleClickhouseSession,
    hasAiQueryAssist: true
  },
  [PamAccountType.SSH]: {
    gatewayAccountType: PamAccountType.SSH,
    handler: handleSSHSession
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
