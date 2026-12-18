import fs from "fs";
import knex, { Knex } from "knex";
import net from "net";
import oracledb from "oracledb";
import { connectInSequence } from "tedious/lib/connector.js";

import { EntityNotFoundError, RuleViolationError } from "@app/domains/lib/errors";
import {
  GATEWAY_PROXY_HOST,
  GatewayProxyProtocol,
  getMissingGatewayMessage,
  TGatewayConnectionService,
  TGatewayRoutingService
} from "@app/domains/platform/gateway/ce/module";
import {
  TSqlCredentialsRotationGeneratedCredentials,
  TSqlCredentialsRotationWithConnection
} from "@app/ee/services/secret-rotation-v2/shared/sql-credentials/sql-credentials-rotation-types";
import { getConfig } from "@app/lib/config/env";
import { DatabaseError } from "@app/lib/errors";
import { alphaNumericNanoId } from "@app/lib/nanoid";
import { getTlsServerNameOptions } from "@app/lib/tls";
import { lookupFromCheckedAddresses } from "@app/lib/validator";
import { verifyHostInputValidity } from "@app/lib/validator/validate-host";

import { AppConnectionProvider } from "../../models/app-connection-enums";
import { TAppConnectionRaw, TSqlConnection } from "../../models/app-connection-types";
import { TSqlConnectionConfig } from "../../models/providers/shared-sql/sql-connection-types";

const EXTERNAL_REQUEST_TIMEOUT = 10 * 1000;

const SQL_CONNECTION_CLIENT_MAP = {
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
export const sqlConnectionVerifyQuery = (app: keyof typeof SQL_CONNECTION_CLIENT_MAP) =>
  app === AppConnectionProvider.OracleDB ? "SELECT 1 FROM DUAL" : "Select 1";

// PlanetScale requires the connection username in `<user>.<branch>` form so its proxy can route to
// the correct branch, but the underlying DB role is just `<user>`. Strip the branch suffix for
// role-level statements (ALTER USER / ALTER LOGIN). Only applies to PlanetScale hosts so that
// legitimate dotted usernames on other providers are left untouched.
const PLANETSCALE_HOST_SUFFIX = ".psdb.cloud";

export const roleUsernameForHost = (username: string, host: string) => {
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

type TSqlTlsServerNameOptions = ReturnType<typeof getTlsServerNameOptions>;

type TSqlDriverConnectionConfig =
  | {
      ssl:
        | false
        | ({ rejectUnauthorized: boolean; ca: string | undefined } & TSqlTlsServerNameOptions)
        | { sslCA: string | undefined; sslServerDNMatch: boolean };
    }
  | {
      options:
        | { trustServerCertificate: boolean; encrypt: true; cryptoCredentialsDetails: { ca?: string } }
        | { encrypt: false };
    };

export type TSqlClientDeps = {
  gatewayConnectionService: Pick<TGatewayConnectionService, "getPlatformConnectionDetailsByGatewayId" | "withProxy">;
  gatewayRoutingService?: Pick<TGatewayRoutingService, "resolveEffectiveGatewayId">;
};

export class SqlClient {
  constructor(
    private readonly connection: TSqlConnectionConfig,
    private readonly deps: TSqlClientDeps
  ) {}

  private static getConnectionConfig({
    app,
    credentials: { host, sslCertificate, sslEnabled, sslRejectUnauthorized }
  }: {
    app: TSqlConnection["app"];
    credentials: Pick<
      TSqlConnection["credentials"],
      "host" | "sslCertificate" | "sslEnabled" | "sslRejectUnauthorized"
    >;
  }): TSqlDriverConnectionConfig {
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
  }

  // MySQL and MSSQL keep the configured host, which they use for the TLS server name, the certificate check and the
  // login, and open the socket to the checked addresses
  private static withCheckedAddresses(
    app: TSqlConnection["app"],
    host: string,
    port: number,
    checkedAddresses: string[],
    connectionConfig: TSqlDriverConnectionConfig
  ) {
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
  }

  // if TNS_ADMIN is set and the directory exists, we assume it's a wallet connection for OracleDB
  private static isOracleWalletConnection(app: AppConnectionProvider): boolean {
    const { TNS_ADMIN } = getConfig();

    return app === AppConnectionProvider.OracleDB && !!TNS_ADMIN && fs.existsSync(TNS_ADMIN);
  }

  private static getOracleWalletKnexClient(
    credentials: Pick<TSqlConnection["credentials"], "username" | "password" | "database">
  ): Knex {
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
  }

  /** Connects directly, without a gateway. The caller destroys the client. */
  private async connect() {
    const {
      app,
      credentials: { host: baseHost, database, port, password, username }
    } = this.connection;

    if (SqlClient.isOracleWalletConnection(app)) {
      return SqlClient.getOracleWalletKnexClient({ username, password, database });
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
      ...SqlClient.withCheckedAddresses(
        app,
        baseHost,
        port,
        checkedAddresses,
        SqlClient.getConnectionConfig(this.connection)
      )
    };

    const client = knex({
      client: SQL_CONNECTION_CLIENT_MAP[app],
      version: SQL_CONNECTION_CLIENT_VERSION[app],
      connection
    });

    return client;
  }

  async execute<T>(operation: (client: Knex) => Promise<T>): Promise<T> {
    const { gatewayConnectionService, gatewayRoutingService } = this.deps;
    const { credentials, app, gatewayId: directGatewayId, gatewayPoolId } = this.connection;

    if (gatewayPoolId && !gatewayRoutingService) {
      throw new RuleViolationError({
        message: "Pool-backed connections require gatewayRoutingService at the call site"
      });
    }
    const gatewayId =
      gatewayPoolId && gatewayRoutingService
        ? await gatewayRoutingService.resolveEffectiveGatewayId({ gatewayId: directGatewayId, gatewayPoolId })
        : directGatewayId;

    if (gatewayId) {
      const [targetHost] = await verifyHostInputValidity({
        host: credentials.host,
        isGateway: true,
        isDynamicSecret: false
      });
      const platformConnectionDetails = await gatewayConnectionService.getPlatformConnectionDetailsByGatewayId({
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
        if (SqlClient.isOracleWalletConnection(app)) {
          return SqlClient.getOracleWalletKnexClient({ username, password, database });
        }

        return knex({
          client: SQL_CONNECTION_CLIENT_MAP[app],
          version: SQL_CONNECTION_CLIENT_VERSION[app],
          connection: {
            database: credentials.database,
            port: proxyPort,
            host: app === AppConnectionProvider.Postgres ? GATEWAY_PROXY_HOST : "localhost",
            user: credentials.username,
            password: credentials.password,
            connectionTimeoutMillis: EXTERNAL_REQUEST_TIMEOUT,
            ...SqlClient.getConnectionConfig({ app, credentials })
          }
        });
      };

      return gatewayConnectionService.withProxy(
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

    const client = await this.connect();
    try {
      return await operation(client);
    } finally {
      await client.destroy();
    }
  }

  async validateCredentials() {
    try {
      await this.execute(async (client) => {
        await client.raw(sqlConnectionVerifyQuery(this.connection.app));
      });
      return this.connection.credentials;
    } catch (error) {
      throw new RuleViolationError({
        message: `Unable to validate connection: ${
          (error as Error)?.message?.replaceAll(this.connection.credentials.password, "********************") ??
          "verify credentials"
        }`
      });
    }
  }

  async transferCredentialsToPlatform(
    callback: (credentials: TSqlConnectionConfig["credentials"]) => Promise<TAppConnectionRaw>
  ) {
    const { credentials, app } = this.connection;

    const newPassword = alphaNumericNanoId(32);

    try {
      return await this.execute((client) => {
        return client.transaction(async (tx) => {
          const filteredUsername = roleUsernameForHost(credentials.username, credentials.host);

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
  }
}
