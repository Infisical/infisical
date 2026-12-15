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

import { TActorContext } from "@app/domains/lib/actor-context";
import { TInstanceConfigService } from "@app/domains/platform/instance-config-core/ce/module";
import { SecretSync } from "@app/services/secret-sync/secret-sync-enums";

import { AppConnectionProvider, AWSRegion } from "../../models/app-connection-enums";
import { AwsLoadBalancerType } from "../../models/providers/aws/aws-connection-enums";
import { TAwsConnection } from "../../models/providers/aws/aws-connection-types";
import { TConnectAppConnection } from "../../services/dependencies";
import { getAwsConnectionConfig } from "./aws-connection-fns";

export type TListAwsConnectionKmsKeys = {
  connectionId: string;
  region: AWSRegion;
  destination: SecretSync.AWSParameterStore | SecretSync.AWSSecretsManager;
};

export type TListAwsConnectionIamUsers = {
  connectionId: string;
};

export type TListAwsConnectionLoadBalancers = {
  connectionId: string;
  region: AWSRegion;
};

export type TListAwsConnectionListeners = {
  connectionId: string;
  region: AWSRegion;
  loadBalancerArn: string;
};

const listAwsKmsKeys = async (
  appConnection: TAwsConnection,
  { region, destination }: Pick<TListAwsConnectionKmsKeys, "region" | "destination">,
  instanceConfigService: TInstanceConfigService
) => {
  const { credentials } = await getAwsConnectionConfig(appConnection, instanceConfigService, region);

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
};

const listAwsIamUsers = async (appConnection: TAwsConnection, instanceConfigService: TInstanceConfigService) => {
  const { region, credentials } = await getAwsConnectionConfig(appConnection, instanceConfigService);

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
};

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

const listAwsLoadBalancers = async (
  appConnection: TAwsConnection,
  { region }: { region: AWSRegion },
  instanceConfigService: TInstanceConfigService
): Promise<TAwsLoadBalancerInfo[]> => {
  const { credentials } = await getAwsConnectionConfig(appConnection, instanceConfigService, region);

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
};

const listAwsListeners = async (
  appConnection: TAwsConnection,
  { region, loadBalancerArn }: { region: AWSRegion; loadBalancerArn: string },
  instanceConfigService: TInstanceConfigService
): Promise<TAwsListenerInfo[]> => {
  const { credentials } = await getAwsConnectionConfig(appConnection, instanceConfigService, region);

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
};

export class AwsConnectionService {
  constructor(
    private readonly getAppConnection: TConnectAppConnection,
    private readonly instanceConfigService: TInstanceConfigService
  ) {}

  async listKmsKeys({ connectionId, region, destination }: TListAwsConnectionKmsKeys, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAwsConnection>(AppConnectionProvider.AWS, connectionId, actor);

    const kmsKeys = await listAwsKmsKeys(appConnection, { region, destination }, this.instanceConfigService);

    return kmsKeys;
  }

  async listIamUsers({ connectionId }: TListAwsConnectionIamUsers, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAwsConnection>(AppConnectionProvider.AWS, connectionId, actor);

    const iamUsers = await listAwsIamUsers(appConnection, this.instanceConfigService);

    return iamUsers;
  }

  async listLoadBalancers({ connectionId, region }: TListAwsConnectionLoadBalancers, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAwsConnection>(AppConnectionProvider.AWS, connectionId, actor);

    const loadBalancers = await listAwsLoadBalancers(appConnection, { region }, this.instanceConfigService);

    return loadBalancers;
  }

  async listListeners({ connectionId, region, loadBalancerArn }: TListAwsConnectionListeners, actor: TActorContext) {
    const appConnection = await this.getAppConnection<TAwsConnection>(AppConnectionProvider.AWS, connectionId, actor);

    const listeners = await listAwsListeners(appConnection, { region, loadBalancerArn }, this.instanceConfigService);

    return listeners;
  }
}
