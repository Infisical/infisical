import ConnectionString from "mongodb-connection-string-url";

import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";

import {
  AWS_STS_MIN_DURATION_SECONDS,
  buildAwsSessionAttribution,
  generateAwsIamSessionCredentials,
  generateRdsAuthToken,
  isAwsSessionAttributionEnabled
} from "../pam-session/aws-iam/aws-iam-federation";
import { AZURE_SCOPES, getAzureAccessToken } from "../pam-session/azure/azure-federation";
import { mintGcpAccessToken } from "../pam-session/gcp/gcp-federation";
import { PamAccountType, PamPostgresAuthMethod, PamSshAuthMethod } from "../pam/pam-enums";
import {
  extractGatewayTarget,
  isCredentialConfigured,
  ORACLE_MAX_PASSWORD_LENGTH,
  ORACLE_MIN_GATEWAY_VERSION,
  qualifyUsernameWithDomain
} from "./pam-account-schemas";

export { ORACLE_MAX_PASSWORD_LENGTH, ORACLE_MIN_GATEWAY_VERSION };

export enum TestConnectionMode {
  SQL = "sql",
  MongoDB = "mongodb",
  Redis = "redis",
  LDAP = "ldap",
  Kubernetes = "kubernetes",
  SSH = "ssh",
  Snowflake = "snowflake",
  ClickHouse = "clickhouse",
  Tcp = "tcp"
}

// the request the gateway's /v1/test-connection handler expects, discriminated by `mode`
export type TestConnectionRequest =
  | {
      mode: TestConnectionMode.SQL;
      dialect: "postgres" | "mysql" | "mssql" | "oracle";
      username: string;
      password?: string;
      database: string;
      schema?: string;
      sslEnabled?: boolean;
      sslRejectUnauthorized?: boolean;
      sslCertificate?: string;
      authMethod?: string;
      domain?: string;
      realm?: string;
      kdcAddress?: string;
      spn?: string;
    }
  | {
      mode: TestConnectionMode.MongoDB;
      username: string;
      password?: string;
      authSource: string;
      sslEnabled?: boolean;
      sslRejectUnauthorized?: boolean;
      sslCertificate?: string;
    }
  | {
      mode: TestConnectionMode.Redis;
      username?: string;
      password?: string;
      sslEnabled?: boolean;
      sslRejectUnauthorized?: boolean;
      sslCertificate?: string;
    }
  | {
      mode: TestConnectionMode.LDAP;
      username: string;
      password?: string;
      useLdaps?: boolean;
      ldapRejectUnauthorized?: boolean;
      ldapCaCert?: string;
      ldapTlsServerName?: string;
    }
  | {
      mode: TestConnectionMode.Kubernetes;
      authMethod: "service-account-token" | "gateway-kubernetes-auth";
      token?: string;
      namespace?: string;
      serviceAccountName?: string;
      sslRejectUnauthorized?: boolean;
      sslCertificate?: string;
    }
  | {
      mode: TestConnectionMode.SSH;
      authMethod: string;
      username: string;
      password?: string;
      privateKey?: string;
      certificate?: string;
    }
  | {
      mode: TestConnectionMode.Snowflake;
      account: string;
      authMethod: string;
      username: string;
      password?: string;
      token?: string;
      privateKey?: string;
      privateKeyPassphrase?: string;
      warehouse?: string;
      database?: string;
      schema?: string;
      role?: string;
    }
  | {
      mode: TestConnectionMode.ClickHouse;
      username: string;
      password?: string;
      database: string;
      httpPort?: number;
      nativePort?: number;
      sslEnabled?: boolean;
      sslRejectUnauthorized?: boolean;
      sslCertificate?: string;
    }
  | {
      mode: TestConnectionMode.ClickHouse;
      probeOnly: true;
      database: string;
      httpPort?: number;
      nativePort?: number;
      sslEnabled?: boolean;
      sslRejectUnauthorized?: boolean;
      sslCertificate?: string;
    }
  | { mode: TestConnectionMode.Tcp };

const SQL_DIALECTS = {
  [PamAccountType.Postgres]: "postgres",
  [PamAccountType.CockroachDB]: "postgres",
  [PamAccountType.MySQL]: "mysql",
  [PamAccountType.MsSQL]: "mssql",
  [PamAccountType.OracleDB]: "oracle"
} as const;

const tcp = (host: string, port: number) => ({ host, port, request: { mode: TestConnectionMode.Tcp } as const });

export const testVerifiesCredential = (request: TestConnectionRequest): boolean =>
  request.mode !== TestConnectionMode.Tcp && !("probeOnly" in request && request.probeOnly);

export const exceedsOraclePasswordLimit = (
  accountType: PamAccountType,
  credentials: Record<string, unknown> | null
): boolean =>
  accountType === PamAccountType.OracleDB &&
  typeof credentials?.password === "string" &&
  credentials.password.length > ORACLE_MAX_PASSWORD_LENGTH;

// An update without a credential normally gets a reachability check only, so an editor can't send the stored
// credential to a host they choose. With the target unchanged, health checks already send it there, so it can
// check a new default schema, which would otherwise save unchecked.
export const checksNewDefaultSchemaWithStoredCredential = ({
  previousSchema,
  nextSchema,
  targetChanged
}: {
  previousSchema?: string;
  nextSchema?: string;
  targetChanged: boolean;
}): boolean => !targetChanged && Boolean(nextSchema) && nextSchema !== previousSchema;

// resolves the gateway target and the per-type auth request
export const buildGatewayConnectionTest = async (
  accountType: PamAccountType,
  connectionDetails: Record<string, unknown>,
  credentials: Record<string, unknown> | null,
  orgId: string,
  // Off for account create and update, which must not fail against a gateway predating the test they need.
  // checkDefaultSchema is on only for them: the gateway reports a missing schema as a failure that scheduled
  // checks would read as a rejected credential, and stop on.
  opts?: { allowNewerGatewayTests?: boolean; checkDefaultSchema?: boolean }
): Promise<{
  host: string;
  port: number;
  request: TestConnectionRequest;
  additionalPorts?: number[];
} | null> => {
  const creds = credentials && isCredentialConfigured(accountType, credentials) ? credentials : null;

  const target =
    accountType === PamAccountType.WindowsAd
      ? {
          host: (connectionDetails as { dcAddress: string }).dcAddress,
          port: (connectionDetails as { port: number }).port
        }
      : await extractGatewayTarget(accountType, connectionDetails);
  if (target.port === undefined) return null;
  const { host, port } = target as { host: string; port: number };

  switch (accountType) {
    case PamAccountType.Postgres:
    case PamAccountType.CockroachDB:
    case PamAccountType.MySQL:
    case PamAccountType.MsSQL:
    case PamAccountType.OracleDB: {
      const cd = connectionDetails as {
        database: string;
        schema?: string;
        sslEnabled?: boolean;
        sslRejectUnauthorized?: boolean;
        sslCertificate?: string;
      };
      const c = creds as {
        authMethod?: string;
        username: string;
        password?: string;
        awsRegion?: string;
        roleArn?: string;
        domain?: string;
        realm?: string;
        kdcAddress?: string;
        spn?: string;
      } | null;
      if (!c) return tcp(host, port);
      const needsNewerGateway =
        (accountType === PamAccountType.MsSQL && c.authMethod !== "sql-login") ||
        accountType === PamAccountType.OracleDB;
      if (needsNewerGateway && !opts?.allowNewerGatewayTests) return tcp(host, port);
      if (exceedsOraclePasswordLimit(accountType, c)) return tcp(host, port);
      // An IAM login's password is a token Infisical mints per connection, so the test mints its own
      const password =
        c.authMethod === PamPostgresAuthMethod.AwsIam
          ? await generateRdsAuthToken({
              roleArn: c.roleArn!,
              externalId: orgId,
              roleSessionName: "infisical-pam-connection-test",
              region: c.awsRegion!,
              host,
              port,
              username: c.username
            })
          : c.password;
      return {
        host,
        port,
        request: {
          mode: TestConnectionMode.SQL,
          dialect: SQL_DIALECTS[accountType],
          username: c.username,
          password,
          database: cd.database,
          schema: opts?.checkDefaultSchema ? cd.schema : undefined,
          sslEnabled: cd.sslEnabled,
          sslRejectUnauthorized: cd.sslRejectUnauthorized,
          sslCertificate: cd.sslCertificate,
          ...(accountType === PamAccountType.MsSQL
            ? {
                authMethod: c.authMethod,
                domain: c.domain,
                realm: c.realm,
                kdcAddress: c.kdcAddress,
                spn: c.spn
              }
            : {})
        }
      };
    }
    case PamAccountType.MongoDB: {
      const cd = connectionDetails as {
        connectionString: string;
        database: string;
        sslEnabled?: boolean;
        sslRejectUnauthorized?: boolean;
        sslCertificate?: string;
      };
      const c = creds as { username: string; password?: string } | null;
      if (!c) return tcp(host, port);
      const authSource = new ConnectionString(cd.connectionString).searchParams.get("authSource") || cd.database;
      return {
        host,
        port,
        request: {
          mode: TestConnectionMode.MongoDB,
          username: c.username,
          password: c.password,
          authSource,
          sslEnabled: cd.sslEnabled,
          sslRejectUnauthorized: cd.sslRejectUnauthorized,
          sslCertificate: cd.sslCertificate
        }
      };
    }
    case PamAccountType.Redis: {
      const cd = connectionDetails as {
        sslEnabled?: boolean;
        sslRejectUnauthorized?: boolean;
        sslCertificate?: string;
      };
      const c = creds as { username?: string; password?: string } | null;
      if (!c) return tcp(host, port);
      return {
        host,
        port,
        request: {
          mode: TestConnectionMode.Redis,
          username: c.username,
          password: c.password,
          sslEnabled: cd.sslEnabled,
          sslRejectUnauthorized: cd.sslRejectUnauthorized,
          sslCertificate: cd.sslCertificate
        }
      };
    }
    case PamAccountType.Kubernetes: {
      const cd = connectionDetails as { sslRejectUnauthorized?: boolean; sslCertificate?: string };
      const c = creds as {
        authMethod: string;
        serviceAccountToken?: string;
        namespace?: string;
        serviceAccountName?: string;
      } | null;
      if (c?.authMethod === "service-account-token" && c.serviceAccountToken) {
        return {
          host,
          port,
          request: {
            mode: TestConnectionMode.Kubernetes,
            authMethod: "service-account-token",
            token: c.serviceAccountToken,
            sslRejectUnauthorized: cd.sslRejectUnauthorized,
            sslCertificate: cd.sslCertificate
          }
        };
      }
      if (c?.authMethod === "gateway-kubernetes-auth" && c.namespace && c.serviceAccountName) {
        return {
          host,
          port,
          request: {
            mode: TestConnectionMode.Kubernetes,
            authMethod: "gateway-kubernetes-auth",
            namespace: c.namespace,
            serviceAccountName: c.serviceAccountName
          }
        };
      }
      return tcp(host, port);
    }
    case PamAccountType.WindowsAd: {
      const cd = connectionDetails as {
        domain: string;
        useLdaps?: boolean;
        ldapRejectUnauthorized?: boolean;
        ldapCaCert?: string;
        ldapTlsServerName?: string;
      };
      const c = creds as { username: string; password?: string } | null;
      if (!c) return tcp(host, port);
      return {
        host,
        port,
        request: {
          mode: TestConnectionMode.LDAP,
          username: qualifyUsernameWithDomain(c.username, cd.domain),
          password: c.password,
          useLdaps: cd.useLdaps,
          ldapRejectUnauthorized: cd.ldapRejectUnauthorized,
          ldapCaCert: cd.ldapCaCert,
          ldapTlsServerName: cd.ldapTlsServerName
        }
      };
    }
    case PamAccountType.SSH: {
      const c = creds as {
        authMethod: string;
        username: string;
        password?: string;
        privateKey?: string;
        certificate?: string;
      } | null;
      if (!c || (c.authMethod === PamSshAuthMethod.Certificate && !c.certificate)) return tcp(host, port);
      return {
        host,
        port,
        request: {
          mode: TestConnectionMode.SSH,
          authMethod: c.authMethod,
          username: c.username,
          password: c.password,
          privateKey: c.privateKey,
          certificate: c.certificate
        }
      };
    }
    case PamAccountType.Snowflake: {
      const cd = connectionDetails as {
        account: string;
        warehouse?: string;
        database?: string;
        schema?: string;
        role?: string;
      };
      const c = creds as {
        authMethod: string;
        username: string;
        password?: string;
        token?: string;
        privateKey?: string;
        privateKeyPassphrase?: string;
      } | null;
      if (!c) return tcp(host, port);
      return {
        host,
        port,
        request: {
          mode: TestConnectionMode.Snowflake,
          account: cd.account,
          authMethod: c.authMethod,
          username: c.username,
          password: c.password,
          token: c.token,
          privateKey: c.privateKey,
          privateKeyPassphrase: c.privateKeyPassphrase,
          warehouse: cd.warehouse,
          database: cd.database,
          schema: cd.schema,
          role: cd.role
        }
      };
    }
    case PamAccountType.ClickHouse: {
      const cd = connectionDetails as {
        database: string;
        port?: number;
        nativePort?: number;
        sslEnabled?: boolean;
        sslRejectUnauthorized?: boolean;
        sslCertificate?: string;
      };
      const c = creds as { username: string; password?: string } | null;
      const details = {
        database: cd.database,
        httpPort: cd.port,
        nativePort: cd.nativePort,
        sslEnabled: cd.sslEnabled,
        sslRejectUnauthorized: cd.sslRejectUnauthorized,
        sslCertificate: cd.sslCertificate
      };
      const additionalPorts = [cd.port, cd.nativePort].filter((p): p is number => typeof p === "number");
      if (!c) {
        // Only a gateway with native support understands probeOnly, and a native port already requires one.
        if (cd.nativePort === undefined) return tcp(host, port);
        return {
          host,
          port,
          additionalPorts,
          request: { mode: TestConnectionMode.ClickHouse, probeOnly: true, ...details }
        };
      }
      return {
        host,
        port,
        additionalPorts,
        request: { mode: TestConnectionMode.ClickHouse, username: c.username, password: c.password, ...details }
      };
    }
    case PamAccountType.Windows:
      return tcp(host, port);
    default:
      return null;
  }
};

// cloud accounts have no gateway-reachable host; the test validates the brokering credentials instead
type CloudConnectionValidator = (params: {
  connectionDetails: Record<string, unknown>;
  credentials: Record<string, unknown> | null;
  orgId: string;
  instanceConfigService: TInstanceConfigService;
}) => Promise<void>;

const AWS_CONNECTION_TEST_SESSION_NAME = "infisical-pam-connection-test";

export const CLOUD_CONNECTION_VALIDATORS: Partial<Record<PamAccountType, CloudConnectionValidator>> = {
  [PamAccountType.AwsIam]: async ({ connectionDetails, orgId }) => {
    await generateAwsIamSessionCredentials({
      roleArn: connectionDetails.roleArn as string,
      externalId: orgId,
      roleSessionName: AWS_CONNECTION_TEST_SESSION_NAME,
      sessionDuration: AWS_STS_MIN_DURATION_SECONDS,
      attribution: isAwsSessionAttributionEnabled(connectionDetails)
        ? buildAwsSessionAttribution({
            federatedUsername: AWS_CONNECTION_TEST_SESSION_NAME,
            sessionId: AWS_CONNECTION_TEST_SESSION_NAME,
            actorType: "identity",
            actorId: AWS_CONNECTION_TEST_SESSION_NAME
          })
        : undefined
    });
  },
  [PamAccountType.AzureCli]: async ({ connectionDetails, credentials }) => {
    if (!credentials) return;
    await getAzureAccessToken({
      tenantId: connectionDetails.tenantId as string,
      clientId: credentials.clientId as string,
      clientSecret: credentials.clientSecret as string,
      scope: AZURE_SCOPES.arm
    });
  },
  [PamAccountType.GcpServiceAccount]: async ({ connectionDetails, credentials, orgId, instanceConfigService }) => {
    if (!credentials) return;
    await mintGcpAccessToken({
      serviceAccountEmail: connectionDetails.serviceAccountEmail as string,
      authMethod: credentials.authMethod as string,
      serviceAccountKeyJson: credentials.serviceAccountKeyJson as string | undefined,
      orgId,
      instanceConfigService
    });
  }
};
