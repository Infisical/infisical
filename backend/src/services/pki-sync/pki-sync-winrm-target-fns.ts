import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import { TKeyStoreFactory } from "@app/keystore/keystore";
import { AppConnection } from "@app/services/app-connection/app-connection-enums";
import {
  LdapTargetConfigurationError,
  resolveLdapBackedHostCredentials
} from "@app/services/app-connection/ldap/ldap-directory-fns";
import { TWinRMConnection, TWinRMCredentials } from "@app/services/app-connection/winrm";

import { PkiSyncError } from "./pki-sync-errors";
import { THealthCheckTarget } from "./pki-sync-types";

export type TWinRMSyncTarget = {
  credentials: TWinRMCredentials;
  gatewayId?: string;
  gatewayPoolId?: string | null;
};

export type TGatewayServices = {
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId" | "getGatewayById">;
  gatewayPoolService?: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">;
  keyStore: Pick<TKeyStoreFactory, "getItem" | "setItemWithExpiry">;
};

type TWinRMDestinationConfig = {
  host: string;
  port?: number;
  sslEnabled?: boolean;
  sslRejectUnauthorized?: boolean;
  sslCertificate?: string;
};

const DEFAULT_WINRM_PORT = 5985;
const DEFAULT_WINRM_HTTPS_PORT = 5986;

const buildLdapBackedWinRMTarget = async (
  pkiSync: THealthCheckTarget,
  gatewayServices: TGatewayServices
): Promise<TWinRMSyncTarget> => {
  const { connection } = pkiSync;
  const { host, port, sslEnabled, sslRejectUnauthorized, sslCertificate } =
    pkiSync.destinationConfig as TWinRMDestinationConfig;

  const credentials = await resolveLdapBackedHostCredentials(
    { connection, host },
    {
      gatewayV2Service: gatewayServices.gatewayV2Service,
      gatewayPoolService: gatewayServices.gatewayPoolService,
      keyStore: gatewayServices.keyStore
    }
  ).catch((err: unknown) => {
    if (err instanceof LdapTargetConfigurationError) {
      throw new PkiSyncError({ shouldRetry: false, message: err.message });
    }
    throw err;
  });

  return {
    credentials: {
      ...credentials,
      port: port ?? (sslEnabled ? DEFAULT_WINRM_HTTPS_PORT : DEFAULT_WINRM_PORT),
      sslEnabled,
      sslRejectUnauthorized,
      sslCertificate
    },
    gatewayId: connection.gatewayId,
    gatewayPoolId: connection.gatewayPoolId
  };
};

export const buildWinRMTarget = async (
  pkiSync: THealthCheckTarget,
  gatewayServices: TGatewayServices
): Promise<TWinRMSyncTarget> => {
  const { connection } = pkiSync;

  if (connection.app === AppConnection.LDAP) return buildLdapBackedWinRMTarget(pkiSync, gatewayServices);

  if (connection.app !== AppConnection.WinRM) {
    throw new PkiSyncError({
      shouldRetry: false,
      message: `A ${connection.app} connection cannot deliver to a Windows Server sync.`
    });
  }

  const credentials = connection.credentials as TWinRMConnection["credentials"];

  const winrmCredentials: TWinRMCredentials = {
    host: credentials.host,
    port: credentials.port ?? DEFAULT_WINRM_PORT,
    username: credentials.username,
    password: credentials.password,
    sslEnabled: credentials.sslEnabled,
    sslRejectUnauthorized: credentials.sslRejectUnauthorized,
    sslCertificate: credentials.sslCertificate
  };

  return {
    credentials: winrmCredentials,
    gatewayId: connection.gatewayId,
    gatewayPoolId: connection.gatewayPoolId
  };
};
