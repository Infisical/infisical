import fs from "fs";
import knex, { Knex } from "knex";
import net from "net";
import oracledb from "oracledb";
import { connectInSequence } from "tedious/lib/connector.js";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import { verifyHostInputValidity } from "@app/ee/services/dynamic-secret/dynamic-secret-fns";
import { TGatewayPoolServiceFactory } from "@app/ee/services/gateway-pool/gateway-pool-service";
import { TGatewayV2ServiceFactory } from "@app/ee/services/gateway-v2/gateway-v2-service";
import {
  TSqlCredentialsRotationGeneratedCredentials,
  TSqlCredentialsRotationWithConnection
} from "@app/ee/services/secret-rotation-v2/shared/sql-credentials/sql-credentials-rotation-types";
import { getConfig } from "@app/lib/config/env";
import { DatabaseError } from "@app/lib/errors";
import { getMissingGatewayMessage } from "@app/lib/gateway-v2/gateway-errors";
import { withGatewayV2Proxy } from "@app/lib/gateway-v2/gateway-v2";
import { GatewayProxyProtocol } from "@app/lib/gateway-v2/types";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { lookupFromCheckedAddresses } from "@app/lib/validator";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAppConnectionRaw, TSqlConnection } from "../../models/app-connection-types";
import { TSqlConnectionConfig } from "../../models/providers/shared-sql/sql-connection-types";

const EXTERNAL_REQUEST_TIMEOUT = 10 * 1000;

export const SQL_CONNECTION_CLIENT_MAP = {
  [AppConnectionProvider.Postgres]: "pg",
  [AppConnectionProvider.MsSql]: "mssql",
  [AppConnectionProvider.MySql]: "mysql2",
  [AppConnectionProvider.OracleDB]: "oracledb"
};

// Pinned so knex skips its version() probe, which throws on servers that don't report as PostgreSQL (CockroachDB)
const SQL_CONNECTION_CLIENT_VERSION: Partial<Record<keyof typeof SQL_CONNECTION_CLIENT_MAP, string>> = {
  [AppConnectionProvider.Postgres]: "16"
};

// Trivial "is this credential valid" query, per dialect (Oracle's SELECT needs a FROM clause).
export const getSqlConnectionVerifyQuery = (app: keyof typeof SQL_CONNECTION_CLIENT_MAP) =>
  app === AppConnectionProvider.OracleDB ? "SELECT 1 FROM DUAL" : "Select 1";

export const getConnectionConfig = ({
  app,
  credentials: { host, sslCertificate, sslEnabled, sslRejectUnauthorized }
}: {
  app: TSqlConnection["app"];
  credentials: Pick<TSqlConnection["credentials"], "host" | "sslCertificate" | "sslEnabled" | "sslRejectUnauthorized">;
}) => {
  switch (app) {
    case AppConnectionProvider.Postgres: {
      return {
        ssl: sslEnabled
          ? {
              rejectUnauthorized: sslRejectUnauthorized,
              ca: sslCertificate,
              ...getTlsServerNameOptions(host)
            }
          : false
      };
    }
    case AppConnectionProvider.MsSql: {
      return {
        options: sslEnabled
          ? {
              trustServerCertificate: !sslRejectUnauthorized,
              encrypt: true,
              cryptoCredentialsDetails: sslCertificate ? { ca: sslCertificate } : {}
            }
          : { encrypt: false }
      };
    }
    case AppConnectionProvider.MySql: {
      return {
        ssl: sslEnabled
          ? {
              rejectUnauthorized: sslRejectUnauthorized,
              ca: sslCertificate
            }
          : false
      };
    }

    case AppConnectionProvider.OracleDB: {
      return {
        ssl: sslEnabled
          ? {
              sslCA: sslCertificate,
              sslServerDNMatch: sslRejectUnauthorized
            }
          : false
      };
    }
    default:
      throw new Error(`Unhandled SQL Connection Config: ${app as AppConnectionProvider}`);
  }
};

// MySQL and MSSQL keep the configured host, which they use for the TLS server name, the certificate check and the
// login, and open the socket to the checked addresses
const withCheckedAddresses = (
  app: TSqlConnection["app"],
  host: string,
  port: number,
  checkedAddresses: string[],
  connectionConfig: ReturnType<typeof getConnectionConfig>
) => {
  if (!checkedAddresses.every((address) => net.isIP(address))) return connectionConfig;
  const lookup = lookupFromCheckedAddresses(checkedAddresses);

  switch (app) {
    case AppConnectionProvider.MySql:
      // Same socket setup as mysql2 uses by default when it opens the connection itself
      return {
        ...connectionConfig,
        stream: () => net.connect({ host, port, lookup }).setNoDelay(true).setKeepAlive(true)
      };
    case AppConnectionProvider.MsSql:
      return {
        ...connectionConfig,
        options: {
          ...("options" in connectionConfig ? connectionConfig.options : {}),
          connector: async (...[options, defaultLookup, signal]: Parameters<typeof connectInSequence>) => {
            if (options.host === host) return connectInSequence(options, lookup as typeof defaultLookup, signal);

            // A redirect host goes through the same host check, and the connection uses its checked addresses. The
            // check stops waiting when tedious aborts the attempt, as tedious does for its own address request.
            signal.throwIfAborted();
            const redirectAddresses = await Promise.race([
              verifyHostInputValidity({ host: options.host, isDynamicSecret: false }),
              new Promise<never>((_, reject) => {
                signal.addEventListener("abort", () => reject(signal.reason), { once: true });
              })
            ]);
            const redirectLookup = redirectAddresses.every((address) => net.isIP(address))
              ? (lookupFromCheckedAddresses(redirectAddresses) as typeof defaultLookup)
              : defaultLookup;
            return connectInSequence(options, redirectLookup, signal);
          }
        }
      };
    default:
      return connectionConfig;
  }
};

// if TNS_ADMIN is set and the directory exists, we assume it's a wallet connection for OracleDB
const isOracleWalletConnection = (app: AppConnectionProvider): boolean => {
  const { TNS_ADMIN } = getConfig();

  return app === AppConnectionProvider.OracleDB && !!TNS_ADMIN && fs.existsSync(TNS_ADMIN);
};

const getOracleWalletKnexClient = (
  credentials: Pick<TSqlConnection["credentials"], "username" | "password" | "database">
): Knex => {
  if (oracledb.thin) {
    try {
      oracledb.initOracleClient();
    } catch (err) {
      const errorMessage = err instanceof Error ? err.message : String(err);
      throw new RuleViolationError({
        message: `Failed to initialize Oracle client: ${errorMessage}. See documentation for instructions: https://infisical.com/docs/integrations/app-connections/oracledb#mutual-tls-wallet`
      });
    }
  }
  return knex({
    client: SQL_CONNECTION_CLIENT_MAP[AppConnectionProvider.OracleDB],
    connection: {
      user: credentials.username,
      password: credentials.password,
      connectString: credentials.database
    }
  });
};

export const getSqlConnectionClient = async (appConnection: Pick<TSqlConnection, "credentials" | "app">) => {
  const {
    app,
    credentials: { host: baseHost, database, port, password, username }
  } = appConnection;

  if (isOracleWalletConnection(app)) {
    return getOracleWalletKnexClient({ username, password, database });
  }

  const checkedAddresses = await verifyHostInputValidity({ host: baseHost, isDynamicSecret: false });
  const [host] = checkedAddresses;

  // Built apart from the knex call because knex's connection types do not list mysql2's stream or tedious's connector
  const connection = {
    database,
    port,
    host: app === AppConnectionProvider.Postgres ? host : baseHost,
    user: username,
    password,
    connectionTimeoutMillis: EXTERNAL_REQUEST_TIMEOUT,
    ...withCheckedAddresses(app, baseHost, port, checkedAddresses, getConnectionConfig(appConnection))
  };

  const client = knex({
    client: SQL_CONNECTION_CLIENT_MAP[app],
    version: SQL_CONNECTION_CLIENT_VERSION[app],
    connection
  });

  return client;
};

export const executeSqlWithPotentialGateway = async <T>(
  config: TSqlConnectionConfig,
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">,
  operation: (client: Knex) => Promise<T>,
  gatewayPoolService?: Pick<TGatewayPoolServiceFactory, "resolveEffectiveGatewayId">
): Promise<T> => {
  const { credentials, app, gatewayId: directGatewayId, gatewayPoolId } = config;

  if (gatewayPoolId && !gatewayPoolService) {
    throw new RuleViolationError({
      message: "Pool-backed connections require gatewayPoolService at the call site"
    });
  }
  const gatewayId =
    gatewayPoolId && gatewayPoolService
      ? await gatewayPoolService.resolveEffectiveGatewayId({ gatewayId: directGatewayId, gatewayPoolId })
      : directGatewayId;

  if (gatewayId) {
    const [targetHost] = await verifyHostInputValidity({
      host: credentials.host,
      isGateway: true,
      isDynamicSecret: false
    });
    const platformConnectionDetails = await gatewayV2Service.getPlatformConnectionDetailsByGatewayId({
      gatewayId,
      targetHost,
      targetPort: credentials.port
    });

    // Falling through to the direct path here would silently bypass the gateway the connection is
    // pinned to and dial the target host from the platform instead.
    if (!platformConnectionDetails) {
      throw new EntityNotFoundError({ message: getMissingGatewayMessage(gatewayId) });
    }

    const createClient = (proxyPort: number): Knex => {
      const { database, username, password } = credentials;
      if (isOracleWalletConnection(app)) {
        return getOracleWalletKnexClient({ username, password, database });
      }

      return knex({
        client: SQL_CONNECTION_CLIENT_MAP[app],
        version: SQL_CONNECTION_CLIENT_VERSION[app],
        connection: {
          database: credentials.database,
          port: proxyPort,
          host: "localhost",
          user: credentials.username,
          password: credentials.password,
          connectionTimeoutMillis: EXTERNAL_REQUEST_TIMEOUT,
          ...getConnectionConfig({ app, credentials })
        }
      });
    };

    return withGatewayV2Proxy(
      async (proxyPort) => {
        const client = createClient(proxyPort);
        try {
          return await operation(client);
        } finally {
          await client.destroy();
        }
      },
      {
        protocol: GatewayProxyProtocol.Tcp,
        ...platformConnectionDetails
      }
    );
  }

  // Non-gateway path
  const client = await getSqlConnectionClient({ app, credentials });
  try {
    return await operation(client);
  } finally {
    await client.destroy();
  }
};

export const validateSqlConnectionCredentials = async (
  config: TSqlConnectionConfig,
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">
) => {
  try {
    await executeSqlWithPotentialGateway(config, gatewayV2Service, async (client) => {
      await client.raw(getSqlConnectionVerifyQuery(config.app));
    });
    return config.credentials;
  } catch (error) {
    throw new RuleViolationError({
      message: `Unable to validate connection: ${
        (error as Error)?.message?.replaceAll(config.credentials.password, "********************") ??
        "verify credentials"
      }`
    });
  }
};

// PlanetScale requires the connection username in `<user>.<branch>` form so its proxy can route to
// the correct branch, but the underlying DB role is just `<user>`. Strip the branch suffix for
// role-level statements (ALTER USER / ALTER LOGIN). Only applies to PlanetScale hosts so that
// legitimate dotted usernames on other providers are left untouched.
const PLANETSCALE_HOST_SUFFIX = ".psdb.cloud";

export const getRoleUsernameForHost = (username: string, host: string) => {
  const isPlanetScaleHost = host.toLowerCase().endsWith(PLANETSCALE_HOST_SUFFIX);
  if (isPlanetScaleHost && username.includes(".")) {
    return username.slice(0, username.indexOf("."));
  }
  return username;
};

export const SQL_CONNECTION_ALTER_LOGIN_STATEMENT: Record<
  TSqlCredentialsRotationWithConnection["connection"]["app"],
  (credentials: TSqlCredentialsRotationGeneratedCredentials[number]) => [string, Knex.RawBinding]
> = {
  [AppConnectionProvider.Postgres]: ({ username, password }) => [
    `ALTER USER ?? WITH PASSWORD '${password}';`,
    [username]
  ],
  [AppConnectionProvider.MsSql]: ({ username, password }) => [
    `ALTER LOGIN ?? WITH PASSWORD = '${password}';`,
    [username]
  ],
  [AppConnectionProvider.MySql]: ({ username, password }) => [
    `ALTER USER ??@'%' IDENTIFIED BY '${password}';`,
    [username]
  ],
  [AppConnectionProvider.OracleDB]: ({ username, password }) => [
    `ALTER USER ?? IDENTIFIED BY "${password}"`,
    [username]
  ]
};

export const transferSqlConnectionCredentialsToPlatform = async (
  config: TSqlConnectionConfig,
  callback: (credentials: TSqlConnectionConfig["credentials"]) => Promise<TAppConnectionRaw>,
  gatewayV2Service: Pick<TGatewayV2ServiceFactory, "getPlatformConnectionDetailsByGatewayId">
) => {
  const { credentials, app } = config;

  const newPassword = alphaNumericNanoId(32);

  try {
    return await executeSqlWithPotentialGateway(config, gatewayV2Service, (client) => {
      return client.transaction(async (tx) => {
        const filteredUsername = getRoleUsernameForHost(credentials.username, credentials.host);

        await tx.raw(
          ...SQL_CONNECTION_ALTER_LOGIN_STATEMENT[app]({ username: filteredUsername, password: newPassword })
        );
        return callback({
          ...credentials,
          password: newPassword
        });
      });
    });
  } catch (error) {
    // update/create service function will handle
    if (error instanceof DatabaseError) {
      throw error;
    }

    throw new RuleViolationError({
      message:
        (error as Error)?.message?.replaceAll(newPassword, "********************") ??
        "Encountered an error transferring credentials to platform"
    });
  }
};
