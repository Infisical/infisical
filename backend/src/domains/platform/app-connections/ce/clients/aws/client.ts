import {
  DescribeListenersCommand,
  DescribeLoadBalancersCommand,
  ElasticLoadBalancingV2Client
} from "@aws-sdk/client-elastic-load-balancing-v2";
import { IAMClient, ListUsersCommand, type User } from "@aws-sdk/client-iam";
import {
  type AliasListEntry,
  DescribeKeyCommand,
  type KeyMetadata,
  KMSClient,
  ListAliasesCommand
} from "@aws-sdk/client-kms";
import {
  AssumeRoleCommand,
  GetCallerIdentityCommand,
  STSClient,
  STSClientConfig,
  STSServiceException
} from "@aws-sdk/client-sts";
import { AxiosError } from "axios";

import { ProjectType } from "@app/db/schemas";
import { ExternalSystemError, RuleViolationError } from "@app/domains/lib/errors";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { CustomAWSHasher } from "@app/lib/aws/hashing";
import { AWS_BACKGROUND_REQUEST_TIMEOUTS } from "@app/lib/aws/request-timeouts";
import { crypto } from "@app/lib/crypto/cryptography";
import { logger } from "@app/lib/logger";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";

import { AppConnectionProvider, AWSRegion } from "../../models/app-connection-enums";
import { TAppConnectionRaw } from "../../models/app-connection-types";
import { AwsConnectionMethod, AwsLoadBalancerType } from "../../models/providers/aws/aws-connection-enums";
import { TAwsConnectionConfig } from "../../models/providers/aws/aws-connection-types";

export const awsConnectionOption = ({
  INF_APP_CONNECTION_AWS_ACCESS_KEY_ID
}: {
  INF_APP_CONNECTION_AWS_ACCESS_KEY_ID?: string;
}) => {
  return {
    name: "AWS" as const,
    app: AppConnectionProvider.AWS as const,
    methods: Object.values(AwsConnectionMethod) as [AwsConnectionMethod.AssumeRole, AwsConnectionMethod.AccessKey],
    accessKeyId: INF_APP_CONNECTION_AWS_ACCESS_KEY_ID
  };
};

export const buildAwsConnectionConfig = (
  connection: Pick<TAppConnectionRaw, "orgId" | "version" | "method"> & {
    projectId?: string | null;
    projectType?: string;
  },
  credentials: TAwsConnectionConfig["credentials"]
): TAwsConnectionConfig =>
  ({
    app: AppConnectionProvider.AWS,
    method: connection.method as AwsConnectionMethod,
    credentials,
    orgId: connection.orgId,
    projectId: connection.projectId,
    version: connection.version,
    projectType: connection.projectType
  }) as TAwsConnectionConfig;

export type TAwsLoadBalancerInfo = {
  loadBalancerArn: string;
  loadBalancerName: string;
  type: AwsLoadBalancerType;
  scheme: string;
  state: string;
  vpcId?: string;
  dnsName?: string;
};

export type TAwsListenerInfo = {
  listenerArn: string;
  port: number;
  protocol: string;
  loadBalancerArn: string;
  sslPolicy?: string;
  certificates?: Array<{
    certificateArn: string;
    isDefault: boolean;
  }>;
};

export type TAwsSessionCredentials = { accessKeyId: string; secretAccessKey: string; sessionToken?: string };

export class AwsClient {
  constructor(
    private readonly connection: TAwsConnectionConfig,
    private readonly instanceConfigService: TInstanceConfigService
  ) {}

  async getConfig(
    region = AWSRegion.US_EAST_1,
    { stsRequestHandler }: { stsRequestHandler?: STSClientConfig["requestHandler"] } = {}
  ): Promise<{ region: AWSRegion; credentials: TAwsSessionCredentials }> {
    let accessKeyId: string;
    let secretAccessKey: string;
    let sessionToken: undefined | string;

    const { method, credentials, orgId, projectId, version, projectType } = this.connection;

    switch (method) {
      case AwsConnectionMethod.AssumeRole: {
        const { INF_APP_CONNECTION_AWS_ACCESS_KEY_ID, INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY } =
          await this.instanceConfigService.getOverridableEnv();
        const stsRegion = AwsClient.getStsSigningRegion(credentials.stsEndpoint);

        const client = new STSClient({
          region: stsRegion.region || region,
          sha256: CustomAWSHasher,
          // only override the endpoint when explicitly set; otherwise preserve the SDK's
          // default region/FIPS endpoint resolution so existing connections are unaffected
          ...(credentials.stsEndpoint && stsRegion.isValidEndpoint
            ? { endpoint: credentials.stsEndpoint }
            : {
                useFipsEndpoint: crypto.isFipsModeEnabled()
              }),
          credentials:
            INF_APP_CONNECTION_AWS_ACCESS_KEY_ID && INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY
              ? {
                  accessKeyId: INF_APP_CONNECTION_AWS_ACCESS_KEY_ID,
                  secretAccessKey: INF_APP_CONNECTION_AWS_SECRET_ACCESS_KEY
                }
              : undefined, // if hosting on AWS
          ...(stsRequestHandler ? { requestHandler: stsRequestHandler } : {})
        });

        // v1 (legacy) always used orgId; v2+ uses projectId when available, orgId otherwise.
        // Certificate Manager connections try orgId first (the recommended ExternalID),
        // then fall back to projectId for backwards compatibility with existing trust policies.
        const externalIds: string[] = [];
        if ((version ?? 1) >= 2) {
          if (projectType === ProjectType.CertificateManager) {
            externalIds.push(orgId);
            if (projectId && projectId !== orgId) externalIds.push(projectId);
          } else {
            externalIds.push(projectId ?? orgId);
          }
        } else {
          externalIds.push(orgId);
        }

        let assumeRes;
        let lastErr: unknown;
        for (const externalId of externalIds) {
          try {
            const command = new AssumeRoleCommand({
              RoleArn: credentials.roleArn,
              RoleSessionName: `infisical-app-connection-${crypto.nativeCrypto.randomUUID()}`,
              DurationSeconds: 900, // 15 mins
              ExternalId: externalId
            });
            // eslint-disable-next-line no-await-in-loop
            assumeRes = await client.send(command);
            lastErr = undefined;
            break;
          } catch (err) {
            lastErr = err;
            logger.info(`AssumeRole with ExternalId failed, trying next candidate [roleArn=${credentials.roleArn}]`);
          }
        }
        if (lastErr) throw lastErr as Error;

        if (!assumeRes?.Credentials?.AccessKeyId || !assumeRes?.Credentials?.SecretAccessKey) {
          throw new RuleViolationError({
            message: "Failed to assume role - verify credentials and role configuration"
          });
        }

        accessKeyId = assumeRes.Credentials.AccessKeyId;
        secretAccessKey = assumeRes.Credentials.SecretAccessKey;
        sessionToken = assumeRes.Credentials?.SessionToken;
        break;
      }
      case AwsConnectionMethod.AccessKey: {
        accessKeyId = credentials.accessKeyId;
        secretAccessKey = credentials.secretAccessKey;
        break;
      }
      default:
        // eslint-disable-next-line @typescript-eslint/restrict-template-expressions
        throw new ExternalSystemError({ message: `Unsupported AWS connection method: ${method}` });
    }

    return {
      region,
      credentials: {
        accessKeyId,
        secretAccessKey,
        sessionToken
      }
    };
  }

  async validateCredentials() {
    const stsEndpoint =
      this.connection.method === AwsConnectionMethod.AssumeRole ? this.connection.credentials.stsEndpoint : undefined;
    const stsRegion = AwsClient.getStsSigningRegion(stsEndpoint);

    if (stsEndpoint && (!stsRegion.region || !(Object.values(AWSRegion) as string[]).includes(stsRegion.region))) {
      throw new RuleViolationError({
        message: `STS endpoint must target a supported AWS region. "${stsEndpoint}" does not resolve to a supported region.`
      });
    }

    try {
      await this.getCallerIdentity();
    } catch (error: unknown) {
      logger.error(error, "Error validating AWS connection credentials");

      // The SDK throws on non-2xx, so AWS-level failures land here.
      if (error instanceof STSServiceException) {
        throw new ExternalSystemError({
          message: `Unable to validate credentials: ${
            error.message ??
            `AWS responded with a status code of ${error.$metadata.httpStatusCode}. Verify credentials and try again.`
          }`
        });
      }

      let message: string;

      if (error instanceof AxiosError) {
        // eslint-disable-next-line @typescript-eslint/no-unsafe-member-access
        message = (error.response?.data?.message as string) || error.message || "verify credentials";
      } else {
        message = (error as Error)?.message || "verify credentials";
      }

      throw new RuleViolationError({
        message: `Unable to validate connection: ${message}`
      });
    }

    return this.connection.credentials;
  }

  // True when STS calls go to the connection's own endpoint instead of the SDK's endpoint for the region.
  usesCustomStsEndpoint() {
    if (this.connection.method !== AwsConnectionMethod.AssumeRole) return false;
    return AwsClient.getStsSigningRegion(this.connection.credentials.stsEndpoint).isValidEndpoint;
  }

  async getAccountId(): Promise<string | null> {
    try {
      const response = await this.getCallerIdentity();
      return response.Account ?? null;
    } catch (error) {
      logger.error(error, "Failed to retrieve AWS account ID via STS");
      return null;
    }
  }

  // Unlike getAccountId, this throws, so a caller can tell a failed lookup apart and never keys data on a missing ID.
  // Pass credentials from getConfig to reuse an assumed role's session instead of assuming the role again.
  async getCallerAccountId(region: AWSRegion, credentials?: TAwsSessionCredentials): Promise<string> {
    const stsEndpoint =
      this.connection.method === AwsConnectionMethod.AssumeRole ? this.connection.credentials.stsEndpoint : undefined;
    const stsRegion = AwsClient.getStsSigningRegion(stsEndpoint);

    const sts = new STSClient({
      region: stsRegion.region || region,
      sha256: CustomAWSHasher,
      credentials: credentials ?? (await this.getConfig(region)).credentials,
      ...(stsEndpoint && stsRegion.isValidEndpoint
        ? { endpoint: stsEndpoint }
        : { useFipsEndpoint: crypto.isFipsModeEnabled() }),
      requestHandler: AWS_BACKGROUND_REQUEST_TIMEOUTS
    });

    const { Account } = await sts.send(new GetCallerIdentityCommand({}));
    if (!Account) {
      throw new ExternalSystemError({ message: "AWS STS did not return the connection's account ID" });
    }
    return Account;
  }

  private async getCallerIdentity() {
    const awsConfig = await this.getConfig();

    const stsEndpoint =
      this.connection.method === AwsConnectionMethod.AssumeRole ? this.connection.credentials.stsEndpoint : undefined;
    const stsRegion = AwsClient.getStsSigningRegion(stsEndpoint);

    const sts = new STSClient({
      region: stsRegion.region ?? awsConfig.region,
      credentials: awsConfig.credentials,
      ...(stsEndpoint && stsRegion.isValidEndpoint ? { endpoint: stsEndpoint } : {})
    });

    return sts.send(new GetCallerIdentityCommand({}));
  }

  async listKmsKeys({
    region,
    destination
  }: {
    region: AWSRegion;
    destination: SecretSync.AWSParameterStore | SecretSync.AWSSecretsManager;
  }) {
    const { credentials } = await this.getConfig(region);

    const awsKms = new KMSClient({
      credentials,
      region
    });

    const aliasEntries: AliasListEntry[] = [];
    let aliasMarker: string | undefined;
    do {
      // eslint-disable-next-line no-await-in-loop
      const response = await awsKms.send(new ListAliasesCommand({ Limit: 100, Marker: aliasMarker }));
      aliasEntries.push(...(response.Aliases || []));
      aliasMarker = response.NextMarker;
    } while (aliasMarker);

    const keyMetadataRecord: Record<string, KeyMetadata | undefined> = {};
    for await (const aliasEntry of aliasEntries) {
      if (aliasEntry.TargetKeyId) {
        const keyDescription = await awsKms.send(new DescribeKeyCommand({ KeyId: aliasEntry.TargetKeyId }));

        keyMetadataRecord[aliasEntry.TargetKeyId] = keyDescription.KeyMetadata;
      }
    }

    const validAliasEntries = aliasEntries.filter((aliasEntry) => {
      if (!aliasEntry.TargetKeyId) return false;

      if (destination === SecretSync.AWSParameterStore && aliasEntry.AliasName === "alias/aws/ssm") return true;

      if (destination === SecretSync.AWSSecretsManager && aliasEntry.AliasName === "alias/aws/secretsmanager")
        return true;

      if (aliasEntry.AliasName?.includes("alias/aws/")) return false;

      const keyMetadata = keyMetadataRecord[aliasEntry.TargetKeyId];

      if (!keyMetadata || keyMetadata.KeyUsage !== "ENCRYPT_DECRYPT" || keyMetadata.KeySpec !== "SYMMETRIC_DEFAULT")
        return false;

      return true;
    });

    const kmsKeys = validAliasEntries.map((aliasEntry) => {
      return {
        id: aliasEntry.TargetKeyId!,
        alias: aliasEntry.AliasName!
      };
    });

    return kmsKeys;
  }

  async listIamUsers() {
    const { region, credentials } = await this.getConfig();

    const iam = new IAMClient({ credentials, region });

    const userEntries: User[] = [];
    let userMarker: string | undefined;
    do {
      // eslint-disable-next-line no-await-in-loop
      const response = await iam.send(new ListUsersCommand({ MaxItems: 100, Marker: userMarker }));
      userEntries.push(...(response.Users || []));
      userMarker = response.Marker;
    } while (userMarker);

    return userEntries;
  }

  async listLoadBalancers({ region }: { region: AWSRegion }): Promise<TAwsLoadBalancerInfo[]> {
    const { credentials } = await this.getConfig(region);

    const elbClient = new ElasticLoadBalancingV2Client({
      credentials,
      region
    });

    const loadBalancers: TAwsLoadBalancerInfo[] = [];
    let marker: string | undefined;

    do {
      // eslint-disable-next-line no-await-in-loop
      const response = await elbClient.send(
        new DescribeLoadBalancersCommand({
          Marker: marker
        })
      );

      if (response.LoadBalancers) {
        for (const lb of response.LoadBalancers) {
          if (lb.LoadBalancerArn && lb.LoadBalancerName && lb.Type) {
            if (lb.Type === AwsLoadBalancerType.Application || lb.Type === AwsLoadBalancerType.Network) {
              loadBalancers.push({
                loadBalancerArn: lb.LoadBalancerArn,
                loadBalancerName: lb.LoadBalancerName,
                type: lb.Type as AwsLoadBalancerType,
                scheme: lb.Scheme || "unknown",
                state: lb.State?.Code || "unknown",
                vpcId: lb.VpcId,
                dnsName: lb.DNSName
              });
            }
          }
        }
      }

      marker = response.NextMarker;
    } while (marker);

    return loadBalancers;
  }

  async listListeners({
    region,
    loadBalancerArn
  }: {
    region: AWSRegion;
    loadBalancerArn: string;
  }): Promise<TAwsListenerInfo[]> {
    const { credentials } = await this.getConfig(region);

    const elbClient = new ElasticLoadBalancingV2Client({
      credentials,
      region
    });

    const listeners: TAwsListenerInfo[] = [];
    let marker: string | undefined;

    do {
      // eslint-disable-next-line no-await-in-loop
      const response = await elbClient.send(
        new DescribeListenersCommand({
          LoadBalancerArn: loadBalancerArn,
          Marker: marker
        })
      );

      if (response.Listeners) {
        for (const listener of response.Listeners) {
          if (
            listener.ListenerArn &&
            listener.Port &&
            listener.Protocol &&
            (listener.Protocol === "HTTPS" || listener.Protocol === "TLS")
          ) {
            listeners.push({
              listenerArn: listener.ListenerArn,
              port: listener.Port,
              protocol: listener.Protocol,
              loadBalancerArn,
              sslPolicy: listener.SslPolicy,
              certificates: listener.Certificates?.map((cert) => ({
                certificateArn: cert.CertificateArn || "",
                isDefault: cert.IsDefault || false
              }))
            });
          }
        }
      }

      marker = response.NextMarker;
    } while (marker);

    return listeners;
  }

  // Regional and VPC PrivateLink STS endpoints reject requests whose SigV4 credential scope region
  // doesn't match the endpoint's region. In AWS STS hosts the region is the label following the "sts"
  // (or "sts-fips") service label (e.g. sts.eu-west-1.amazonaws.com,
  // vpce-0abc.sts.eu-west-1.vpce.amazonaws.com), so parse it out of the host. Returns undefined for the
  // global endpoint (sts.amazonaws.com) and non-AWS hosts (e.g. LocalStack), where the caller's region
  // is used and region scoping isn't enforced.
  private static getStsSigningRegion(stsEndpoint?: string) {
    if (!stsEndpoint) {
      return {
        region: null,
        isValidEndpoint: false
      };
    }

    try {
      const { hostname } = new URL(stsEndpoint);

      const labels = hostname.split(".");
      const stsLabelIndex = labels.findIndex((label) => label === "sts" || label === "sts-fips");
      const region = stsLabelIndex === -1 ? undefined : labels[stsLabelIndex + 1];

      // the global endpoint (sts.amazonaws.com) has the domain in the region position, not a region
      if (region === "amazonaws") {
        return {
          region: null,
          isValidEndpoint: false
        };
      }

      return {
        region,
        isValidEndpoint: true
      };
    } catch {
      return {
        region: null,
        isValidEndpoint: false
      };
    }
  }
}
