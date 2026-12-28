import { Knex } from "knex";

import { SqlClient, TSqlConnectionConfig } from "@app/domains/platform/app-connections/ce/module";
import type { TGatewayConnectionService, TGatewayRoutingService } from "@app/domains/platform/gateway/ce/module";

import { getPamPlatformConnectionDetails } from "../../pam/pam-gateway-fns";
import { PAM_ROTATION_APP_MAP, TSqlRotatableType } from "../pam-rotation-fns";

// Must stay well under the per-account rotation lock TTL so a hung query can't let the lock expire mid-rotation.
export const SQL_QUERY_TIMEOUT = 30 * 1000;

export type TPamSqlConnectionDetails = {
  host: string;
  port: number;
  database: string;
  sslEnabled?: boolean;
  sslRejectUnauthorized?: boolean;
  sslCertificate?: string;
};

export type TPamRotationGatewayDeps = {
  gatewayConnectionService: Pick<
    TGatewayConnectionService,
    "getPlatformConnectionDetailsByGatewayId" | "withProxy" | "agent"
  >;
  gatewayRoutingService: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

// Reuse SqlClient.execute so rotation goes through the same gateway/SSRF path as everything else.
export const withPamSqlClient = async <T>(
  input: {
    accountType: TSqlRotatableType;
    connectionDetails: TPamSqlConnectionDetails;
    auth: { username: string; password: string };
    gatewayId?: string | null;
    gatewayPoolId?: string | null;
  },
  { gatewayConnectionService, gatewayRoutingService }: TPamRotationGatewayDeps,
  operation: (client: Knex) => Promise<T>
): Promise<T> => {
  const { accountType, connectionDetails, auth, gatewayId, gatewayPoolId } = input;

  const config = {
    app: PAM_ROTATION_APP_MAP[accountType],
    credentials: {
      host: connectionDetails.host,
      port: connectionDetails.port,
      database: connectionDetails.database,
      username: auth.username,
      password: auth.password,
      sslEnabled: connectionDetails.sslEnabled ?? false,
      sslRejectUnauthorized: connectionDetails.sslRejectUnauthorized ?? true,
      sslCertificate: connectionDetails.sslCertificate
    },
    gatewayId,
    gatewayPoolId
  } as TSqlConnectionConfig;

  const pamGatewayConnectionService = {
    getPlatformConnectionDetailsByGatewayId: (
      details: Parameters<TGatewayConnectionService["getPlatformConnectionDetailsByGatewayId"]>[0]
    ) => getPamPlatformConnectionDetails(gatewayConnectionService, details),
    withProxy: gatewayConnectionService.withProxy.bind(gatewayConnectionService)
  };

  return new SqlClient(config, {
    gatewayConnectionService: pamGatewayConnectionService,
    gatewayRoutingService
  }).execute(operation);
};
